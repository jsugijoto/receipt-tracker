import { NextRequest, NextResponse } from 'next/server';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError, generateContentWithFallback, GEMINI_MODEL_CHAIN } from '@/lib/gemini';
import { getQuotaStatus, makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';
import { buildFacts, deterministicAnswer } from '@/lib/ask';
import {
  parseFolderAction,
  previewFromExtracted,
  type AskFolder,
  type FolderActionPlan,
  type ParsedAction,
  type ReceiptSnapshot,
} from '@/lib/askActions';

export const maxDuration = 60;

// Page through a table under the caller's RLS policies. No user_id
// filter on purpose: RLS already scopes rows to what this user may
// see (their own receipts plus shared-folder ones), same as the UI.
async function fetchAll(supabase: any, table: string, columns: string) {
  const rows: any[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .range(from, from + 999);
    if (error || !data?.length) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

async function loadData(supabase: any, userId: string) {
  const [receipts, items, collections, splitRows, members, settlements] = await Promise.all([
    fetchAll(
      supabase,
      'receipts',
      'id, user_id, vendor_name, transaction_date, total_amount, tax_amount, tip_amount, category, tags, collection_id, paid_by, paid_by_member_id, paid_by_email, raw_ocr_json'
    ),
    fetchAll(supabase, 'receipt_items', 'receipt_id, item_description, quantity, total_price, category'),
    fetchAll(supabase, 'collections', 'id, name, kind, user_id, emoji'),
    fetchAll(supabase, 'receipt_splits', 'receipt_id, collection_id, member_id, email, share_amount'),
    fetchAll(supabase, 'collection_members', 'id, collection_id, user_id, display_name, email, role, status'),
    fetchAll(supabase, 'settlements', 'id, collection_id'),
  ]);
  const folders: AskFolder[] = collections
    .filter((c: any) => c.kind !== 'single')
    .map((c: any) => ({
      ...c,
      role: members.find((m: any) => m.collection_id === c.id && m.user_id === userId)?.role || null,
      member_count: members.filter((m: any) => m.collection_id === c.id && m.status === 'accepted').length,
      split_count: splitRows.filter((s: any) => s.collection_id === c.id).length,
      settlement_count: settlements.filter((s: any) => s.collection_id === c.id).length,
    }));
  return { receipts, items, collections, splitRows, members, folders };
}

// --- Signed preview / undo tokens -------------------------------------
// No pending-action table: the plan rides in an HMAC-signed token the
// client hands back on Confirm. Tampering fails the signature, the
// token is bound to the user, expires quickly, and execution
// re-checks current state, so replaying an old token aborts instead
// of re-applying. The signing key never leaves the server.
function signingKey(): string | null {
  return process.env.ASK_ACTION_SECRET || process.env.GEMINI_API_KEY || null;
}

function signToken(payload: Record<string, any>): string | null {
  const key = signingKey();
  if (!key) return null;
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token: string, userId: string, type: string): any | null {
  const key = signingKey();
  if (!key || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', key).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.type !== type || payload.user_id !== userId) return null;
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

// --- Execution (all under the caller's RLS session) -------------------

async function createFolder(supabase: any, user: any, name: string, emoji?: string | null) {
  const { data, error } = await supabase
    .from('collections')
    .insert({ user_id: user.id, name, ...(emoji ? { emoji } : {}) })
    .select()
    .single();
  if (error) throw new Error(error.message);
  const { data: profile } = await supabase
    .from('profiles')
    .select('display_name')
    .eq('id', user.id)
    .maybeSingle();
  await supabase.from('collection_members').insert({
    collection_id: data.id,
    user_id: user.id,
    email: user.email,
    display_name: profile?.display_name || null,
    role: 'owner',
    status: 'accepted',
  });
  return data;
}

// Move receipts one by one (raw_ocr_json merge differs per row),
// verifying each update actually landed: RLS can silently match
// zero rows, which must count as a failure, not a success.
async function moveReceipts(
  supabase: any,
  moves: { id: string; to: string | null; restorePayer?: ReceiptSnapshot }[]
): Promise<{ ok: string[]; failed: string[] }> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (let i = 0; i < moves.length; i += 10) {
    await Promise.all(
      moves.slice(i, i + 10).map(async (move) => {
        const { data: existing } = await supabase
          .from('receipts')
          .select('raw_ocr_json')
          .eq('id', move.id)
          .maybeSingle();
        const payload: Record<string, any> = {
          collection_id: move.to,
          raw_ocr_json: { ...(existing?.raw_ocr_json || {}), collection_id: move.to },
        };
        if (move.restorePayer) {
          payload.paid_by = move.restorePayer.paid_by ?? null;
          payload.paid_by_member_id = move.restorePayer.paid_by_member_id ?? null;
          payload.paid_by_email = move.restorePayer.paid_by_email ?? null;
        }
        const { data, error } = await supabase
          .from('receipts')
          .update(payload)
          .eq('id', move.id)
          .select('id');
        if (error || !data?.length) failed.push(move.id);
        else ok.push(move.id);
      })
    );
  }
  return { ok, failed };
}

async function fetchReceiptState(supabase: any, ids: string[]) {
  const rows: any[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await supabase
      .from('receipts')
      .select('id, user_id, collection_id, raw_ocr_json')
      .in('id', ids.slice(i, i + 500));
    rows.push(...(data || []));
  }
  return rows;
}

const currentOf = (r: any) => r.collection_id || r.raw_ocr_json?.collection_id || null;
const stale = (what: string) =>
  NextResponse.json(
    { error: `${what} changed since the preview. Ask again to get a fresh preview.` },
    { status: 409 }
  );

async function executePlan(supabase: any, user: any, plan: FolderActionPlan) {
  if (plan.kind === 'create_folder') {
    const { data: existing } = await supabase
      .from('collections')
      .select('id, name')
      .eq('user_id', user.id)
      .ilike('name', plan.name);
    if (existing?.length) return stale(`A folder called ${plan.name}`);
    const folder = await createFolder(supabase, user, plan.name);
    return {
      answer: `Created folder ${folder.name}.`,
      undo: { kind: 'create', folder_id: folder.id, name: folder.name },
    };
  }

  if (plan.kind === 'rename_folder') {
    const { data: folder } = await supabase
      .from('collections')
      .select('id, name')
      .eq('id', plan.folder_id)
      .maybeSingle();
    if (!folder || folder.name !== plan.folder_name) return stale('That folder');
    const { data, error } = await supabase
      .from('collections')
      .update({ name: plan.new_name })
      .eq('id', plan.folder_id)
      .select('id');
    if (error || !data?.length) throw new Error(error?.message || 'Rename was blocked.');
    return {
      answer: `Renamed ${plan.folder_name} to ${plan.new_name}.`,
      undo: { kind: 'rename', folder_id: plan.folder_id, from: plan.folder_name, to: plan.new_name },
    };
  }

  if (plan.kind === 'delete_folder') {
    const { data: folder } = await supabase
      .from('collections')
      .select('id, name, user_id')
      .eq('id', plan.folder_id)
      .maybeSingle();
    if (!folder || folder.name !== plan.folder_name || folder.user_id !== user.id) {
      return stale('That folder');
    }
    const inside = await fetchAll(supabase, 'receipts', 'id, collection_id');
    const insideIds = inside.filter((r: any) => r.collection_id === plan.folder_id).map((r: any) => r.id);
    const planned = new Set(plan.receipts.map((r) => r.id));
    if (insideIds.length !== planned.size || insideIds.some((id: string) => !planned.has(id))) {
      return stale('The receipts in that folder');
    }
    const { data, error } = await supabase
      .from('collections')
      .delete()
      .eq('id', plan.folder_id)
      .select('id');
    if (error || !data?.length) throw new Error(error?.message || 'Delete was blocked.');
    return {
      answer: `Deleted folder ${plan.folder_name}. Its ${plan.receipts.length} receipts are kept, unfiled.`,
      undo: {
        kind: 'delete',
        name: plan.folder_name,
        emoji: plan.emoji ?? null,
        receipt_ids: plan.receipts.map((r) => r.id),
      },
    };
  }

  // move_receipts
  const state = await fetchReceiptState(supabase, plan.receipts.map((r) => r.id));
  const byId = new Map(state.map((r) => [r.id, r]));
  for (const snap of plan.receipts) {
    const row = byId.get(snap.id);
    if (!row || row.user_id !== user.id || currentOf(row) !== snap.from) {
      return stale('One of those receipts');
    }
  }
  let targetId = plan.target_id;
  let createdFolderId: string | null = null;
  if (plan.create_target && plan.target_name) {
    const { data: existing } = await supabase
      .from('collections')
      .select('id')
      .eq('user_id', user.id)
      .ilike('name', plan.target_name)
      .limit(1);
    if (existing?.length) {
      targetId = existing[0].id;
    } else {
      const folder = await createFolder(supabase, user, plan.target_name);
      targetId = folder.id;
      createdFolderId = folder.id;
    }
  }
  const { ok, failed } = await moveReceipts(
    supabase,
    plan.receipts.map((r) => ({ id: r.id, to: targetId }))
  );
  if (!ok.length) throw new Error('None of the receipts could be moved. They may be in a folder you cannot edit.');
  const okSet = new Set(ok);
  return {
    answer:
      (targetId
        ? `Moved ${ok.length} receipt${ok.length === 1 ? '' : 's'} into ${plan.target_name}.`
        : `Unfiled ${ok.length} receipt${ok.length === 1 ? '' : 's'}.`) +
      (failed.length ? ` ${failed.length} could not be moved.` : ''),
    undo: {
      kind: 'move',
      receipts: plan.receipts.filter((r) => okSet.has(r.id)),
      target_id: targetId,
      created_folder_id: createdFolderId,
      target_name: plan.target_name,
    },
  };
}

async function executeUndo(supabase: any, user: any, undo: any) {
  if (undo.kind === 'create') {
    const inside = await fetchAll(supabase, 'receipts', 'id, collection_id');
    if (inside.some((r: any) => r.collection_id === undo.folder_id)) {
      return NextResponse.json(
        { error: `${undo.name} has receipts in it now, so undo will not delete it. Move them out first.` },
        { status: 409 }
      );
    }
    const { data, error } = await supabase
      .from('collections')
      .delete()
      .eq('id', undo.folder_id)
      .eq('user_id', user.id)
      .select('id');
    if (error || !data?.length) throw new Error(error?.message || 'Undo was blocked.');
    return { answer: `Undone. Folder ${undo.name} deleted.` };
  }
  if (undo.kind === 'rename') {
    const { data: folder } = await supabase
      .from('collections')
      .select('id, name')
      .eq('id', undo.folder_id)
      .maybeSingle();
    if (!folder || folder.name !== undo.to) return stale('That folder');
    const { data, error } = await supabase
      .from('collections')
      .update({ name: undo.from })
      .eq('id', undo.folder_id)
      .select('id');
    if (error || !data?.length) throw new Error(error?.message || 'Undo was blocked.');
    return { answer: `Undone. Folder is called ${undo.from} again.` };
  }
  if (undo.kind === 'delete') {
    const folder = await createFolder(supabase, user, undo.name, undo.emoji);
    const state = await fetchReceiptState(supabase, undo.receipt_ids || []);
    const back = state.filter((r) => r.user_id === user.id && currentOf(r) === null);
    const { ok } = await moveReceipts(supabase, back.map((r) => ({ id: r.id, to: folder.id })));
    const skipped = (undo.receipt_ids?.length || 0) - ok.length;
    return {
      answer:
        `Undone. Recreated ${undo.name} and refiled ${ok.length} receipts.` +
        (skipped > 0 ? ` ${skipped} were no longer unfiled or belong to someone else, left as-is.` : '') +
        ' Members and split history are not restored.',
    };
  }
  if (undo.kind === 'move') {
    const snaps: ReceiptSnapshot[] = undo.receipts || [];
    const state = await fetchReceiptState(supabase, snaps.map((r) => r.id));
    const byId = new Map(state.map((r) => [r.id, r]));
    const back = snaps.filter((s) => {
      const row = byId.get(s.id);
      return row && row.user_id === user.id && currentOf(row) === undo.target_id;
    });
    const { ok } = await moveReceipts(
      supabase,
      back.map((s) => ({ id: s.id, to: s.from, restorePayer: s }))
    );
    let note = '';
    if (undo.created_folder_id) {
      const inside = await fetchAll(supabase, 'receipts', 'id, collection_id');
      if (!inside.some((r: any) => r.collection_id === undo.created_folder_id)) {
        await supabase.from('collections').delete().eq('id', undo.created_folder_id).eq('user_id', user.id);
        note = ` Folder ${undo.target_name} was created for that move, so it was deleted too.`;
      }
    }
    const skipped = snaps.length - ok.length;
    return {
      answer:
        `Undone. ${ok.length} receipt${ok.length === 1 ? '' : 's'} back where they were.` +
        (skipped > 0 ? ` ${skipped} had moved since, left as-is.` : '') +
        note,
    };
  }
  return NextResponse.json({ error: 'Nothing to undo.' }, { status: 400 });
}

// Unusual phrasing only: the model extracts a structured plan, code
// validates and previews it. Temperature 0, free chain, quota guard
// via the shared tracker, same as every other AI route.
async function extractPlanWithAi(
  supabase: any,
  user: any,
  question: string,
  data: Awaited<ReturnType<typeof loadData>>
): Promise<ParsedAction> {
  const apiKey = process.env.GEMINI_API_KEY;
  const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
  if (!apiKey || !quota.some((q) => q.remaining > 0)) {
    return {
      message:
        'Free AI quota for today is used up, so I could not parse that phrasing. Try a direct form like "move my Costco receipts to a Groceries folder".',
    };
  }
  const vendors = [...new Set(data.receipts.map((r: any) => r.vendor_name).filter(Boolean))].slice(0, 60);
  const categories = [...new Set(data.receipts.map((r: any) => r.category).filter(Boolean))];
  const ai = new GoogleGenAI({ apiKey });
  const response = await generateContentWithFallback(
    ai,
    {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Today: ${new Date().toISOString().slice(0, 10)}
Folders: ${JSON.stringify(data.folders.map((f) => f.name))}
Vendors: ${JSON.stringify(vendors)}
Categories: ${JSON.stringify(categories)}
Request: ${question}`,
            },
          ],
        },
      ],
      config: {
        systemInstruction: `Extract a folder-management plan from the request. Kinds: create_folder (name), rename_folder (folder, new_name), delete_folder (folder), move_receipts (target_folder, filter), remove_from_folder (filter). Filter fields: vendor, category, tag, search, source_folder, unfiled, period_from, period_to, period_label (YYYY-MM-DD). Use exact folder/vendor/category names from the lists when they match. Never invent a filter that was not asked for. If it is not a folder action, kind is "none".`,
        temperature: 0,
        topP: 0.1,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            kind: {
              type: Type.STRING,
              enum: ['create_folder', 'rename_folder', 'delete_folder', 'move_receipts', 'remove_from_folder', 'none'],
            },
            name: { type: Type.STRING },
            folder: { type: Type.STRING },
            new_name: { type: Type.STRING },
            target_folder: { type: Type.STRING },
            filter: {
              type: Type.OBJECT,
              properties: {
                vendor: { type: Type.STRING },
                category: { type: Type.STRING },
                tag: { type: Type.STRING },
                search: { type: Type.STRING },
                source_folder: { type: Type.STRING },
                unfiled: { type: Type.BOOLEAN },
                period_from: { type: Type.STRING },
                period_to: { type: Type.STRING },
                period_label: { type: Type.STRING },
              },
            },
          },
          required: ['kind'],
        },
      },
    },
    'ask-folder-action',
    makeUsageTracker(supabase, user.id)
  );
  let extracted: any = {};
  try {
    extracted = JSON.parse(response?.text || '{}');
  } catch {}
  return previewFromExtracted(extracted, data.receipts, data.items, data.folders, user.id);
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) {
    return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
  }
  const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
  return NextResponse.json({ quota });
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }
    if (!(await isAllowedUser(supabase))) {
      return NextResponse.json({ error: NOT_ALLOWED_MESSAGE }, { status: 403 });
    }
    const body = await request.json().catch(() => ({}));

    // Confirm / undo taps from the preview card. The signed token is
    // the only authority; the client cannot edit the plan.
    if (body.confirm_token || body.undo_token) {
      const isUndo = Boolean(body.undo_token);
      const payload = verifyToken(body.confirm_token || body.undo_token, user.id, isUndo ? 'undo' : 'confirm');
      if (!payload) {
        return NextResponse.json(
          { error: 'That preview expired or was already used. Ask again to get a fresh one.' },
          { status: 400 }
        );
      }
      const result: any = isUndo
        ? await executeUndo(supabase, user, payload.undo)
        : await executePlan(supabase, user, payload.plan);
      if (result instanceof NextResponse) return result;
      const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
      return NextResponse.json({
        answer: result.answer,
        quota,
        ai_used: false,
        undo_token: result.undo
          ? signToken({
              type: 'undo',
              user_id: user.id,
              nonce: randomUUID(),
              exp: Date.now() + 24 * 60 * 60 * 1000,
              undo: result.undo,
            })
          : undefined,
      });
    }

    const question = String(body.question || '').trim().slice(0, 500);
    if (!question) {
      return NextResponse.json({ error: 'Ask a question first.' }, { status: 400 });
    }
    const history = Array.isArray(body.history)
      ? body.history.slice(-6).map((h: any) => ({
          role: h.role === 'assistant' ? 'assistant' : 'user',
          text: String(h.text || '').slice(0, 1000),
        }))
      : [];

    const data = await loadData(supabase, user.id);
    const { receipts, items, splitRows, members, folders } = data;

    // Folder actions first: preview, never execute from the question.
    const action = parseFolderAction(question, receipts, items, folders, user.id);
    if (action) {
      const parsed = action.needs_llm
        ? await extractPlanWithAi(supabase, user, question, data)
        : action;
      const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
      if (parsed.plan && parsed.preview) {
        const confirmToken = signToken({
          type: 'confirm',
          user_id: user.id,
          nonce: randomUUID(),
          exp: Date.now() + 10 * 60 * 1000,
          plan: parsed.plan,
        });
        if (!confirmToken) {
          return NextResponse.json(
            { error: 'Folder actions need a server signing key (GEMINI_API_KEY or ASK_ACTION_SECRET).' },
            { status: 500 }
          );
        }
        return NextResponse.json({
          answer: `${parsed.preview.summary} Nothing has changed yet, confirm below to do it.`,
          action_preview: parsed.preview,
          confirm_token: confirmToken,
          quota,
          ai_used: Boolean(action.needs_llm),
        });
      }
      return NextResponse.json({
        answer: parsed.message || 'I could not work out that folder action.',
        quota,
        ai_used: Boolean(action.needs_llm),
      });
    }

    const folderNames = new Map<string, string>(folders.map((f) => [f.id, f.name]));
    const memberNames = new Map<string, string>(
      members.map((m: any) => [m.id, m.display_name || m.email || 'Someone'])
    );
    const splits = splitRows.map((s: any) => ({
      receipt_id: s.receipt_id,
      display_name: (s.member_id && memberNames.get(s.member_id)) || s.email || null,
      amount: Number(s.share_amount) || 0,
    }));
    const facts = buildFacts(question, receipts, items, folderNames, splits);
    const scope = facts.period || facts.all_time;
    const meta = {
      receipt_count: scope.receipt_count,
      date_range: scope.date_range,
      period_label: facts.period_asked?.label || 'all time',
    };

    const quotaBefore = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
    const apiKey = process.env.GEMINI_API_KEY;
    const anyQuotaLeft = quotaBefore.some((q) => q.remaining > 0);

    // Free plan hard stop: no AI call at all once every free model is
    // at its stop line. The computed answer still goes out, it just
    // is not phrased by the model.
    if (!apiKey || !anyQuotaLeft) {
      return NextResponse.json({
        answer:
          deterministicAnswer(question, facts) +
          '\n\n(Free AI quota for today is used up, so this is the computed answer without AI phrasing. It resets at midnight Pacific.)',
        meta,
        quota: quotaBefore,
        ai_used: false,
      });
    }

    // Structured query plan, computed in code before the model runs.
    // The model only classifies intent and phrases; it never searches,
    // aggregates, or does arithmetic.
    const plan = {
      intent: facts.search
        ? 'search_spending'
        : facts.period_asked
          ? 'period_summary'
          : 'overall_summary',
      period: facts.period_asked,
      search_terms: facts.search?.terms || [],
      basis: facts.search?.matched_item_count
        ? 'line_items_preferred'
        : facts.search
          ? 'whole_receipts'
          : 'receipt_totals',
    };

    const systemInstruction = `You are the receipt assistant inside a personal receipt tracker. Rules, no exceptions:
1. Answer only about the user's receipt data in FACTS, including their folders. Folder changes are handled by a separate preview-and-confirm flow, never claim you moved or deleted anything. Anything else (general knowledge, advice, weather, code, chit-chat beyond a greeting): reply exactly "I can only answer questions about your receipts."
2. Never compute, estimate, round differently, or invent a number. Copy every dollar amount, count, and date verbatim from FACTS.
3. Analysis is already done in FACTS. Do not reason beyond picking the relevant precomputed figures.
4. Always cite the basis: receipt count and date range, and whole-receipt vs line-item total when search results are used.
5. Be short: 2-5 sentences or a short bullet list. No markdown headers, no preamble.
6. If FACTS lacks what was asked, say that plainly instead of guessing.
Return JSON: {"intent": one of search_spending|period_summary|overall_summary|out_of_scope, "answer": string}.`;

    const prompt = `${history.length ? `Recent conversation:\n${history.map((h: any) => `${h.role}: ${h.text}`).join('\n')}\n\n` : ''}Question: ${question}

QUERY_PLAN (computed in code): ${JSON.stringify(plan)}

FACTS (computed in code, the only numbers you may use):
${JSON.stringify(facts)}`;

    try {
      const ai = new GoogleGenAI({ apiKey });
      const response = await generateContentWithFallback(
        ai,
        {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            systemInstruction,
            temperature: 0,
            topP: 0.1,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                intent: {
                  type: Type.STRING,
                  enum: ['search_spending', 'period_summary', 'overall_summary', 'out_of_scope'],
                },
                answer: { type: Type.STRING },
              },
              required: ['intent', 'answer'],
            },
          },
        },
        'ask-chat',
        makeUsageTracker(supabase, user.id)
      );
      let text = '';
      try {
        text = String(JSON.parse(response?.text || '{}').answer || '').trim();
      } catch {
        text = (response?.text || '').trim();
      }
      // Deterministic guard: every dollar figure in the phrasing must
      // exist in the computed facts. One invented number and we fall
      // back to the template answer instead.
      const factNumbers: number[] = [];
      const collect = (v: any) => {
        if (typeof v === 'number') factNumbers.push(v);
        else if (Array.isArray(v)) v.forEach(collect);
        else if (v && typeof v === 'object') Object.values(v).forEach(collect);
      };
      collect(facts);
      const claimed = [...text.matchAll(/\$([0-9][0-9,]*(?:\.[0-9]{1,2})?)/g)].map((m) =>
        Number(m[1].replace(/,/g, ''))
      );
      const invented = claimed.some(
        (n) => !factNumbers.some((f) => Math.abs(f - n) < 0.011)
      );
      if (invented) {
        console.warn('[ask-chat] model cited a number not in facts, using template');
        text = '';
      }
      const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
      return NextResponse.json({
        answer: text || deterministicAnswer(question, facts),
        meta,
        quota,
        ai_used: Boolean(text),
      });
    } catch (error: any) {
      // Quota/busy/key problems should not lose the answer: fall back
      // to the computed template with a friendly note.
      const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
      return NextResponse.json({
        answer:
          deterministicAnswer(question, facts) +
          `\n\n(${friendlyGeminiError(error)} Showing the computed answer instead.)`,
        meta,
        quota,
        ai_used: false,
      });
    }
  } catch (error: any) {
    console.error('Ask chat error:', error);
    return NextResponse.json({ error: 'Could not answer that. Try again in a minute.' }, { status: 500 });
  }
}
