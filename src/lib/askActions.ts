// Folder management for the Ask chatbot.
//
// Safety shape: a question never mutates anything directly. Code
// parses it into a structured plan, resolves the exact receipts it
// would touch, and returns a preview. Only an explicit Confirm tap
// in the UI executes, and execution re-checks that nothing changed
// since the preview. Every executed action returns an undo token.
//
// The parser is deterministic regex over known folder/vendor/category
// names, so common phrasing costs zero AI quota. The route only asks
// the model to extract a plan when phrasing is unusual, and even then
// the plan is validated and previewed by this same code.

import { parsePeriod, type AskItem, type AskReceipt } from '@/lib/ask';

export interface AskFolder {
  id: string;
  name: string;
  user_id?: string | null;
  kind?: string | null;
  emoji?: string | null;
  /** Caller's role in this folder, if a member. */
  role?: string | null;
  member_count?: number;
  split_count?: number;
  settlement_count?: number;
}

export interface ReceiptSnapshot {
  id: string;
  from: string | null;
  paid_by?: string | null;
  paid_by_member_id?: string | null;
  paid_by_email?: string | null;
}

export type FolderActionPlan =
  | { kind: 'create_folder'; name: string }
  | { kind: 'rename_folder'; folder_id: string; folder_name: string; new_name: string }
  | {
      kind: 'delete_folder';
      folder_id: string;
      folder_name: string;
      emoji?: string | null;
      receipts: ReceiptSnapshot[];
    }
  | {
      kind: 'move_receipts';
      target_id: string | null; // null = unfile
      target_name: string | null;
      create_target: boolean;
      filter_label: string;
      receipts: ReceiptSnapshot[];
    };

export interface ActionPreview {
  kind: FolderActionPlan['kind'];
  title: string;
  summary: string;
  receipt_count: number;
  total: number;
  receipts: { vendor: string; date: string; total: number; from_folder: string | null }[];
  more_receipts: number;
  warnings: string[];
  confirm_label: string;
}

export interface ParsedAction {
  plan?: FolderActionPlan;
  preview?: ActionPreview;
  /** Plain answer when there is nothing to confirm (no matches, already done...). */
  message?: string;
  /** True when it looks like a folder action but deterministic parsing failed. */
  needs_llm?: boolean;
}

const MAX_BULK = 1000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) =>
  `$${r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const cleanName = (s: string) =>
  s.replace(/^["'“”]+|["'“”.!?]+$/g, '').replace(/\s+folder$/i, '').trim().slice(0, 80);

function tagsOf(r: AskReceipt): string[] {
  if (Array.isArray(r.tags) && r.tags.length) return r.tags;
  if (Array.isArray(r.raw_ocr_json?.tags)) return r.raw_ocr_json.tags;
  return [];
}

function currentFolderId(r: AskReceipt): string | null {
  return r.collection_id || r.raw_ocr_json?.collection_id || null;
}

function isSingleSplit(r: AskReceipt): boolean {
  const single = r.raw_ocr_json?.single_split_collection_id;
  return !!single && currentFolderId(r) === single;
}

type FolderResolution =
  | { folder: AskFolder }
  | { error: string }
  | { missing: true; name: string };

function resolveFolder(name: string, folders: AskFolder[], userId: string): FolderResolution {
  const target = norm(cleanName(name));
  if (!target) return { error: 'Which folder do you mean?' };
  const exact = folders.filter((f) => norm(f.name) === target);
  const pool = exact.length
    ? exact
    : folders.filter((f) => norm(f.name).includes(target) || target.includes(norm(f.name)));
  if (pool.length === 1) return { folder: pool[0] };
  if (pool.length > 1) {
    const own = pool.filter((f) => f.user_id === userId);
    if (own.length === 1 && exact.length) return { folder: own[0] };
    return {
      error: `More than one folder matches "${cleanName(name)}": ${pool.map((f) => f.name).join(', ')}. Use the exact name.`,
    };
  }
  return { missing: true, name: cleanName(name) };
}

interface FilterSpec {
  label: string;
  vendor?: string;
  category?: string;
  tag?: string;
  search?: string;
  source_folder_id?: string | null; // undefined = any, null = unfiled only
  period?: { label: string; from: string; to: string } | null;
}

function matchReceipts(
  spec: FilterSpec,
  receipts: AskReceipt[],
  items: AskItem[],
  folders: AskFolder[]
): AskReceipt[] {
  const itemReceiptIds = spec.search
    ? new Set(
        items
          .filter((i) => norm(i.item_description || '').includes(norm(spec.search!)))
          .map((i) => i.receipt_id)
      )
    : null;
  return receipts.filter((r) => {
    if (spec.period && (r.transaction_date < spec.period.from || r.transaction_date > spec.period.to))
      return false;
    const cur = currentFolderId(r);
    const realCur = cur && folders.some((f) => f.id === cur) ? cur : null;
    if (spec.source_folder_id !== undefined && realCur !== spec.source_folder_id) return false;
    if (spec.vendor && !norm(r.vendor_name || '').includes(norm(spec.vendor))) return false;
    if (spec.category && norm(r.category || '') !== norm(spec.category)) return false;
    if (spec.tag && !tagsOf(r).some((t) => norm(t) === norm(spec.tag!))) return false;
    if (spec.search) {
      const term = norm(spec.search);
      const hit =
        norm(r.vendor_name || '').includes(term) ||
        norm(r.category || '').includes(term) ||
        tagsOf(r).some((t) => norm(t).includes(term)) ||
        itemReceiptIds?.has(r.id);
      if (!hit) return false;
    }
    return true;
  });
}

// Turn the phrase between the verb and "to/from <folder>" into a filter.
// e.g. "my Costco receipts from the last 6 months", "groceries category
// receipts", "unfiled receipts", "receipts tagged japan", "receipts with
// olive oil", "all receipts in the Japan folder".
function parseFilter(
  phrase: string,
  question: string,
  receipts: AskReceipt[],
  items: AskItem[],
  folders: AskFolder[],
  userId: string
): { spec: FilterSpec } | { error: string } {
  let p = ` ${norm(phrase)} `;
  const period = parsePeriod(question);
  // Strip period wording so it doesn't pollute the search term.
  p = p
    .replace(/\b(?:in|from|during|over)?\s*(?:the\s+)?(?:last|past)\s+\d{1,3}\s+(?:months?|days?)\b/g, ' ')
    .replace(/\b(?:in|from|during|over)?\s*(?:the\s+)?(?:last|past)\s+(?:12\s+months|year)\b/g, ' ')
    .replace(/\b(?:this month|last month|this year|last year|year to date|ytd)\b/g, ' ')
    .replace(/\b(?:in|from|during)\s+20\d{2}\b/g, ' ');

  const spec: FilterSpec = { period, label: '' };
  const labelBits: string[] = [];

  const sourceMatch = p.match(/\b(?:in|from)\s+(?:the\s+)?(.+?)\s+folder\b/);
  if (/\bunfiled\b|\bno folder\b|\bnot in (?:a|any) folder\b/.test(p)) {
    spec.source_folder_id = null;
    labelBits.push('unfiled');
    p = p.replace(/\bunfiled\b|\bno folder\b|\bnot in (?:a|any) folder\b/g, ' ');
  } else if (sourceMatch) {
    const res = resolveFolder(sourceMatch[1], folders, userId);
    if ('error' in res) return { error: res.error };
    if ('missing' in res) return { error: `There is no folder called "${res.name}".` };
    spec.source_folder_id = res.folder.id;
    labelBits.push(`in ${res.folder.name}`);
    p = p.replace(sourceMatch[0], ' ');
  }

  const tagged = p.match(/\btagged\s+(.+?)(?=\s+receipts?\b|$)/);
  if (tagged) {
    spec.tag = cleanName(tagged[1]);
    labelBits.push(`tagged ${spec.tag}`);
    p = p.replace(tagged[0], ' ');
  }
  const withItem = p.match(/\bwith\s+(.+?)(?=\s+receipts?\b|$)/);
  if (withItem && !spec.tag) {
    spec.search = cleanName(withItem[1]);
    labelBits.push(`with "${spec.search}"`);
    p = p.replace(withItem[0], ' ');
  }
  const catExplicit =
    p.match(/\b(.+?)\s+category\b/) ||
    p.match(/\bcategory\s+(?!receipts?\b)(.+?)(?=\s+receipts?\b|$)/);
  if (catExplicit) {
    spec.category = cleanName(catExplicit[1]);
    labelBits.push(`${spec.category} category`);
    p = p.replace(catExplicit[0], ' ');
  }
  const vendorExplicit = p.match(/\b(?:from|vendor)\s+(.+?)(?=\s+receipts?\b|$)/);
  if (vendorExplicit && !spec.search) {
    spec.vendor = cleanName(vendorExplicit[1]);
    labelBits.push(`from ${spec.vendor}`);
    p = p.replace(vendorExplicit[0], ' ');
  }

  // Whatever is left is a vendor / category / search phrase.
  const leftover = p
    .replace(/\b(?:all|my|the|a|an|every|receipts?|purchases?|ones?)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (leftover && !spec.vendor && !spec.category && !spec.search && !spec.tag) {
    const categories = [...new Set(receipts.map((r) => r.category).filter(Boolean))] as string[];
    const vendors = [...new Set(receipts.map((r) => r.vendor_name).filter(Boolean))];
    if (categories.some((c) => norm(c) === leftover)) {
      spec.category = leftover;
      labelBits.push(`${leftover} category`);
    } else if (vendors.some((v) => norm(v).includes(leftover))) {
      spec.vendor = leftover;
      labelBits.push(`from ${leftover}`);
    } else {
      spec.search = leftover;
      labelBits.push(`matching "${leftover}"`);
    }
  }

  if (
    !spec.vendor && !spec.category && !spec.tag && !spec.search &&
    spec.source_folder_id === undefined && !spec.period
  ) {
    return {
      error:
        'Which receipts? Name a vendor, category, tag, folder, or date range, e.g. "move my Costco receipts to a Groceries folder".',
    };
  }
  if (period) labelBits.push(period.label);
  spec.label = labelBits.join(', ') || 'matching';
  return { spec };
}

function snapshot(r: AskReceipt): ReceiptSnapshot {
  return {
    id: r.id,
    from: currentFolderId(r),
    paid_by: (r as any).paid_by ?? null,
    paid_by_member_id: (r as any).paid_by_member_id ?? null,
    paid_by_email: (r as any).paid_by_email ?? null,
  };
}

function previewReceipts(rows: AskReceipt[], folders: AskFolder[]) {
  const names = new Map(folders.map((f) => [f.id, f.name]));
  const sorted = [...rows].sort((a, b) => (b.transaction_date || '').localeCompare(a.transaction_date || ''));
  return {
    receipt_count: rows.length,
    total: r2(rows.reduce((s, r) => s + (r.total_amount || 0), 0)),
    receipts: sorted.slice(0, 25).map((r) => ({
      vendor: r.vendor_name,
      date: r.transaction_date,
      total: r2(r.total_amount || 0),
      from_folder: (() => {
        const cur = currentFolderId(r);
        return cur ? names.get(cur) || (isSingleSplit(r) ? 'single-receipt split' : null) : null;
      })(),
    })),
    more_receipts: Math.max(0, rows.length - 25),
  };
}

function canEditFolder(f: AskFolder, userId: string): boolean {
  return f.user_id === userId || f.role === 'owner' || f.role === 'editor';
}

export function buildMovePreview(
  spec: FilterSpec,
  target: { id: string | null; name: string | null; create: boolean },
  receipts: AskReceipt[],
  items: AskItem[],
  folders: AskFolder[],
  userId: string
): ParsedAction {
  const own = receipts.filter((r) => (r as any).user_id === userId);
  const matched = matchReceipts(spec, own, items, folders);
  const warnings: string[] = [];
  let rows = target.create ? matched : matched.filter((r) => currentFolderId(r) !== target.id);
  const alreadyThere = matched.length - rows.length;
  if (target.id === null && !target.create) {
    const singles = rows.filter(isSingleSplit);
    if (singles.length) {
      warnings.push(
        `${singles.length} receipt${singles.length === 1 ? '' : 's'} with a single-receipt split will be left alone, that split is not a folder.`
      );
      rows = rows.filter((r) => !isSingleSplit(r));
    }
    rows = rows.filter((r) => {
      const cur = currentFolderId(r);
      return cur && folders.some((f) => f.id === cur);
    });
  }
  if (!rows.length) {
    return {
      message: matched.length
        ? target.id
          ? `Those ${matched.length} receipts (${spec.label}) are already in ${target.name}. Nothing to move.`
          : `Those receipts (${spec.label}) are not in a folder. Nothing to remove.`
        : `No receipts match ${spec.label}. Nothing to move.`,
    };
  }
  if (rows.length > MAX_BULK) {
    return { message: `That matches ${rows.length} receipts, too many for one move (max ${MAX_BULK}). Narrow it down first.` };
  }
  if (alreadyThere > 0 && target.id) {
    warnings.push(`${alreadyThere} already in ${target.name}, skipped.`);
  }
  const targetFolder = target.id ? folders.find((f) => f.id === target.id) : null;
  if (targetFolder && targetFolder.user_id !== userId) {
    warnings.push(`${target.name} is a shared folder, its members will see these receipts.`);
  }
  const sourceIds = new Set(rows.map((r) => currentFolderId(r)).filter(Boolean));
  for (const id of sourceIds) {
    const src = folders.find((f) => f.id === id);
    if (src && src.user_id !== userId) {
      warnings.push(`Some receipts leave the shared folder ${src.name}, its members will lose access to them.`);
    }
  }
  if (rows.some(isSingleSplit)) {
    warnings.push('Receipts with a single-receipt split keep that split history in the background.');
  }
  if (rows.some((r) => (r as any).paid_by_member_id)) {
    warnings.push('Payer info tied to the old folder may be cleared on moved receipts. Undo restores it.');
  }
  if (target.create) warnings.push(`Folder "${target.name}" does not exist yet, it will be created.`);

  const plan: FolderActionPlan = {
    kind: 'move_receipts',
    target_id: target.id,
    target_name: target.name,
    create_target: target.create,
    filter_label: spec.label,
    receipts: rows.map(snapshot),
  };
  const pv = previewReceipts(rows, folders);
  return {
    plan,
    preview: {
      kind: 'move_receipts',
      title: target.name ? `Move to ${target.name}` : 'Remove from folder',
      summary: target.name
        ? `Move ${pv.receipt_count} receipts (${spec.label}, ${money(pv.total)}) into ${target.name}.`
        : `Remove ${pv.receipt_count} receipts (${spec.label}, ${money(pv.total)}) from their folder. They stay in your receipts, unfiled.`,
      ...pv,
      warnings,
      confirm_label: target.name ? `Move ${pv.receipt_count} receipts` : `Unfile ${pv.receipt_count} receipts`,
    },
  };
}

export function buildCreatePreview(name: string, folders: AskFolder[], userId: string): ParsedAction {
  const cleaned = cleanName(name);
  if (!cleaned) return { message: 'Give the folder a name, e.g. "create a folder called Japan".' };
  const existing = folders.find((f) => f.user_id === userId && norm(f.name) === norm(cleaned));
  if (existing) return { message: `You already have a folder called ${existing.name}.` };
  return {
    plan: { kind: 'create_folder', name: cleaned },
    preview: {
      kind: 'create_folder',
      title: `Create folder "${cleaned}"`,
      summary: `Create an empty folder called ${cleaned}.`,
      receipt_count: 0,
      total: 0,
      receipts: [],
      more_receipts: 0,
      warnings: [],
      confirm_label: 'Create folder',
    },
  };
}

export function buildRenamePreview(
  folderName: string,
  newName: string,
  folders: AskFolder[],
  userId: string
): ParsedAction {
  const res = resolveFolder(folderName, folders, userId);
  if ('error' in res) return { message: res.error };
  if ('missing' in res) return { message: `There is no folder called "${res.name}".` };
  const folder = res.folder;
  if (!canEditFolder(folder, userId)) {
    return { message: `You are a viewer in ${folder.name}, so you cannot rename it.` };
  }
  const cleaned = cleanName(newName);
  if (!cleaned) return { message: 'What should the new name be?' };
  if (norm(cleaned) === norm(folder.name)) return { message: `It is already called ${folder.name}.` };
  const clash = folders.find(
    (f) => f.id !== folder.id && f.user_id === userId && norm(f.name) === norm(cleaned)
  );
  if (clash) return { message: `You already have a folder called ${clash.name}. Pick a different name.` };
  return {
    plan: { kind: 'rename_folder', folder_id: folder.id, folder_name: folder.name, new_name: cleaned },
    preview: {
      kind: 'rename_folder',
      title: `Rename "${folder.name}"`,
      summary: `Rename folder ${folder.name} to ${cleaned}. Receipts inside do not change.`,
      receipt_count: 0,
      total: 0,
      receipts: [],
      more_receipts: 0,
      warnings: folder.user_id !== userId ? [`${folder.name} is shared, members will see the new name.`] : [],
      confirm_label: 'Rename folder',
    },
  };
}

export function buildDeletePreview(
  folderName: string,
  receipts: AskReceipt[],
  folders: AskFolder[],
  userId: string
): ParsedAction {
  const res = resolveFolder(folderName, folders, userId);
  if ('error' in res) return { message: res.error };
  if ('missing' in res) return { message: `There is no folder called "${res.name}".` };
  const folder = res.folder;
  if (folder.user_id !== userId) {
    return { message: `Only the owner can delete ${folder.name}. You can remove your own receipts from it instead.` };
  }
  const inside = receipts.filter((r) => currentFolderId(r) === folder.id);
  const warnings = ['Receipts inside are kept, just unfiled. Nothing is deleted.'];
  const others = inside.filter((r) => (r as any).user_id !== userId).length;
  if (others > 0) {
    warnings.push(`${others} receipt(s) inside belong to other members. They will be unfiled, and undo cannot refile them for you.`);
  }
  if ((folder.member_count || 0) > 1) {
    warnings.push(
      `${folder.name} is shared with ${(folder.member_count || 1) - 1} other member(s). Deleting removes their access, and undo cannot restore members.`
    );
  }
  if ((folder.split_count || 0) > 0 || (folder.settlement_count || 0) > 0) {
    warnings.push('Split and settlement history in this folder will be deleted and cannot be undone.');
  }
  const pv = previewReceipts(inside, folders);
  return {
    plan: {
      kind: 'delete_folder',
      folder_id: folder.id,
      folder_name: folder.name,
      emoji: folder.emoji ?? null,
      receipts: inside.map(snapshot),
    },
    preview: {
      kind: 'delete_folder',
      title: `Delete folder "${folder.name}"`,
      summary: `Delete the folder ${folder.name}. Its ${pv.receipt_count} receipts (${money(pv.total)}) stay in your receipts, unfiled.`,
      ...pv,
      warnings,
      confirm_label: 'Delete folder',
    },
  };
}

const ACTION_HINT =
  /\b(create|make|add|new|rename|delete|remove|move|file|put|unfile|take)\b[^.]*\bfolder\b|\bfolder\b[^.]*\b(create|rename|delete|remove)\b|\b(move|file|put|unfile)\b[^.]*\breceipts?\b/i;

export function looksLikeFolderAction(question: string): boolean {
  return ACTION_HINT.test(question);
}

/** Deterministic parse. Returns null when it is not a folder action. */
export function parseFolderAction(
  question: string,
  receipts: AskReceipt[],
  items: AskItem[],
  folders: AskFolder[],
  userId: string
): ParsedAction | null {
  const q = question.trim().replace(/\s+/g, ' ');
  if (!looksLikeFolderAction(q)) return null;

  let m: RegExpMatchArray | null;

  // Rename: "rename folder Japan to Japan Trip" / "rename the Japan folder to ..."
  m = q.match(/^(?:please\s+)?rename\s+(?:the\s+)?(?:folder\s+)?(.+?)(?:\s+folder)?\s+to\s+(.+)$/i);
  if (m) return buildRenamePreview(m[1], m[2], folders, userId);

  // Delete folder (not receipts): "delete the Japan folder"
  m = q.match(/^(?:please\s+)?(?:delete|remove)\s+(?:the\s+)?(?:folder\s+)?(.+?)(?:\s+folder)?$/i);
  if (m && !/receipt/i.test(m[1])) return buildDeletePreview(m[1], receipts, folders, userId);

  // Create: "create a folder called Japan" / "create a Japan folder" / "new folder Japan"
  m =
    q.match(/^(?:please\s+)?(?:create|make|add)\s+(?:a\s+)?(?:new\s+)?folder\s+(?:called\s+|named\s+)?(.+)$/i) ||
    q.match(/^(?:please\s+)?(?:create|make|add)\s+(?:a\s+)?(?:new\s+)?(.+?)\s+folder$/i) ||
    q.match(/^(?:please\s+)?new\s+folder\s+(?:called\s+|named\s+)?(.+)$/i);
  if (m) return buildCreatePreview(m[1], folders, userId);

  // Remove/unfile: "remove Costco receipts from the Groceries folder",
  // "take all receipts out of Japan", "unfile my Safeway receipts"
  m =
    q.match(/^(?:please\s+)?(?:remove|take)\s+(.+?)\s+(?:from|out of)\s+(?:the\s+)?(.+?)(?:\s+folder)?$/i) ||
    q.match(/^(?:please\s+)?unfile\s+(.+)$/i);
  if (m) {
    const phrase = m[2] ? `${m[1]} in the ${cleanName(m[2])} folder` : m[1];
    const parsed = parseFilter(phrase, q, receipts, items, folders, userId);
    if ('error' in parsed) return { message: parsed.error };
    return buildMovePreview(parsed.spec, { id: null, name: null, create: false }, receipts, items, folders, userId);
  }

  // Move: "move my Costco receipts to a Groceries folder",
  // "file all unfiled receipts from last month into Japan",
  // "move receipts in the Japan folder to Archive"
  // Greedy phrase so "receipts in the Japan folder to Archive" splits
  // at the last "to", not the "in" naming the source folder.
  m =
    q.match(/^(?:please\s+)?(?:move|file|put|add)\s+(.+)\s+(?:to|into)\s+(?:a\s+|the\s+)?(.+?)(?:\s+folder)?$/i) ||
    q.match(/^(?:please\s+)?(?:move|file|put|add)\s+(.+?)\s+in\s+(?:a\s+|the\s+)?(.+?)(?:\s+folder)?$/i);
  if (m) {
    const parsed = parseFilter(m[1], q, receipts, items, folders, userId);
    if ('error' in parsed) return { message: parsed.error };
    if (/^(no folder|unfiled|none)$/i.test(cleanName(m[2]))) {
      return buildMovePreview(parsed.spec, { id: null, name: null, create: false }, receipts, items, folders, userId);
    }
    const res = resolveFolder(m[2], folders, userId);
    if ('error' in res) return { message: res.error };
    if ('missing' in res) {
      return buildMovePreview(
        parsed.spec,
        { id: null, name: res.name, create: true },
        receipts, items, folders, userId
      );
    }
    if (!canEditFolder(res.folder, userId)) {
      return { message: `You are a viewer in ${res.folder.name}, so you cannot file receipts there.` };
    }
    return buildMovePreview(
      parsed.spec,
      { id: res.folder.id, name: res.folder.name, create: false },
      receipts, items, folders, userId
    );
  }

  return { needs_llm: true };
}

/** Validate a model-extracted plan and turn it into a preview. */
export function previewFromExtracted(
  extracted: any,
  receipts: AskReceipt[],
  items: AskItem[],
  folders: AskFolder[],
  userId: string
): ParsedAction {
  const kind = String(extracted?.kind || '');
  const str = (v: any) => (typeof v === 'string' ? v.trim().slice(0, 80) : '');
  if (kind === 'create_folder') return buildCreatePreview(str(extracted.name), folders, userId);
  if (kind === 'rename_folder')
    return buildRenamePreview(str(extracted.folder), str(extracted.new_name), folders, userId);
  if (kind === 'delete_folder') return buildDeletePreview(str(extracted.folder), receipts, folders, userId);
  if (kind === 'move_receipts' || kind === 'remove_from_folder') {
    const f = extracted.filter || {};
    const spec: FilterSpec = {
      label: '',
      vendor: str(f.vendor) || undefined,
      category: str(f.category) || undefined,
      tag: str(f.tag) || undefined,
      search: str(f.search) || undefined,
      period:
        f.period_from && f.period_to
          ? { label: str(f.period_label) || 'that period', from: String(f.period_from), to: String(f.period_to) }
          : null,
    };
    if (f.source_folder) {
      const res = resolveFolder(str(f.source_folder), folders, userId);
      if ('folder' in res) spec.source_folder_id = res.folder.id;
    } else if (f.unfiled) {
      spec.source_folder_id = null;
    }
    if (!spec.vendor && !spec.category && !spec.tag && !spec.search && spec.source_folder_id === undefined && !spec.period) {
      return { message: 'Which receipts? Name a vendor, category, tag, folder, or date range.' };
    }
    spec.label =
      [
        spec.vendor && `from ${spec.vendor}`,
        spec.category && `${spec.category} category`,
        spec.tag && `tagged ${spec.tag}`,
        spec.search && `matching "${spec.search}"`,
        spec.source_folder_id === null && 'unfiled',
        spec.period?.label,
      ]
        .filter(Boolean)
        .join(', ') || 'matching';
    if (kind === 'remove_from_folder') {
      return buildMovePreview(spec, { id: null, name: null, create: false }, receipts, items, folders, userId);
    }
    const res = resolveFolder(str(extracted.target_folder), folders, userId);
    if ('error' in res) return { message: res.error };
    if ('missing' in res) {
      return buildMovePreview(spec, { id: null, name: res.name, create: true }, receipts, items, folders, userId);
    }
    if (!canEditFolder(res.folder, userId)) {
      return { message: `You are a viewer in ${res.folder.name}, so you cannot file receipts there.` };
    }
    return buildMovePreview(spec, { id: res.folder.id, name: res.folder.name, create: false }, receipts, items, folders, userId);
  }
  return {
    message:
      'I can create, rename, or delete folders and move receipts between them. Try "move my Costco receipts to a Groceries folder".',
  };
}
