// Deterministic receipt math for the Ask chatbot.
//
// The LLM never sees raw receipts and never does arithmetic: this module
// aggregates everything in code (totals, categories, vendors, months,
// search matches) and hands the model a compact facts object to phrase.
// That keeps answers honest, keeps the prompt small on the free tier,
// and lets us still answer with a template when AI quota is used up.

export interface AskReceipt {
  id: string;
  vendor_name: string;
  transaction_date: string;
  total_amount: number;
  tax_amount?: number | null;
  tip_amount?: number | null;
  category?: string | null;
  tags?: string[] | null;
  collection_id?: string | null;
  paid_by?: string | null;
  raw_ocr_json?: any;
}

export interface AskItem {
  receipt_id: string;
  item_description: string;
  quantity?: number | null;
  total_price: number;
  category?: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `$${r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function tagsOf(r: AskReceipt): string[] {
  if (Array.isArray(r.tags) && r.tags.length) return r.tags;
  if (Array.isArray(r.raw_ocr_json?.tags)) return r.raw_ocr_json.tags;
  return [];
}

function groupSum<T>(rows: T[], key: (row: T) => string | null, amount: (row: T) => number) {
  const map = new Map<string, { name: string; total: number; count: number }>();
  for (const row of rows) {
    const name = key(row);
    if (!name) continue;
    const cur = map.get(name.toLowerCase()) || { name, total: 0, count: 0 };
    cur.total += amount(row) || 0;
    cur.count += 1;
    map.set(name.toLowerCase(), cur);
  }
  return [...map.values()]
    .map((g) => ({ ...g, total: r2(g.total) }))
    .sort((a, b) => b.total - a.total);
}

export interface Period {
  label: string;
  from: string; // YYYY-MM-DD inclusive
  to: string;
}

// "last 6 months", "past year", "this month", "last month", "in 2025"...
export function parsePeriod(question: string, now = new Date()): Period | null {
  const q = question.toLowerCase();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const today = iso(now);

  const months = q.match(/(?:last|past)\s+(\d{1,2})\s+months?/);
  if (months) {
    const from = new Date(now);
    from.setMonth(from.getMonth() - Number(months[1]));
    return { label: `last ${months[1]} months`, from: iso(from), to: today };
  }
  const days = q.match(/(?:last|past)\s+(\d{1,3})\s+days?/);
  if (days) {
    const from = new Date(now.getTime() - Number(days[1]) * 86400000);
    return { label: `last ${days[1]} days`, from: iso(from), to: today };
  }
  if (/(?:last|past)\s+(?:12\s+months|year)/.test(q)) {
    const from = new Date(now);
    from.setFullYear(from.getFullYear() - 1);
    return { label: 'last 12 months', from: iso(from), to: today };
  }
  if (/this month/.test(q)) {
    return { label: 'this month', from: `${today.slice(0, 7)}-01`, to: today };
  }
  if (/last month/.test(q)) {
    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const last = new Date(now.getFullYear(), now.getMonth(), 0);
    return { label: 'last month', from: iso(first), to: iso(last) };
  }
  if (/this year|year to date|ytd/.test(q)) {
    return { label: 'this year', from: `${now.getFullYear()}-01-01`, to: today };
  }
  if (/last year/.test(q)) {
    const y = now.getFullYear() - 1;
    return { label: `last year (${y})`, from: `${y}-01-01`, to: `${y}-12-31` };
  }
  const year = q.match(/\b(?:in|from|during)\s+(20\d{2})\b/);
  if (year) {
    return { label: year[1], from: `${year[1]}-01-01`, to: `${year[1]}-12-31` };
  }
  return null;
}

const STOP = new Set(
  ('how much did do i we spend spent spending on in at for the a an last past this year month months days ' +
    'what was were is are my our me total totals show list find search receipts receipt items item ' +
    'most biggest top average per and or of to with from between during all any have has had buy bought ' +
    'paid pay cost costs when where who which tell give break down breakdown category categories vendor vendors').split(' ')
);

// Words that mean a whole class of spending, expanded before searching.
const SYNONYMS: Record<string, string[]> = {
  gas: ['gas', 'gasoline', 'fuel', 'chevron', 'shell', 'arco', 'exxon', 'mobil', 'valero', 'circle k'],
  groceries: ['groceries', 'grocery', 'safeway', 'trader joe', 'costco', 'whole foods', 'ralphs', 'kroger', 'aldi', 'walmart', 'target'],
  eating: ['restaurant', 'dining', 'food'],
  dining: ['dining', 'restaurant'],
  coffee: ['coffee', 'starbucks', 'peet', 'dunkin', 'cafe'],
  travel: ['travel', 'hotel', 'airline', 'flight', 'airbnb'],
};

export function searchTerms(question: string): string[] {
  const words = question
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
  const terms = new Set<string>();
  for (const w of words) {
    terms.add(w);
    for (const syn of SYNONYMS[w] || []) terms.add(syn);
  }
  return [...terms];
}

function summarize(receipts: AskReceipt[], items: AskItem[], folderNames: Map<string, string>) {
  const total = receipts.reduce((s, r) => s + (r.total_amount || 0), 0);
  const dates = receipts.map((r) => r.transaction_date).filter(Boolean).sort();
  const byCategory = groupSum(receipts, (r) => r.category || 'Uncategorized', (r) => r.total_amount);
  const byVendor = groupSum(receipts, (r) => r.vendor_name || 'Unknown', (r) => r.total_amount);
  const byMonth = groupSum(receipts, (r) => (r.transaction_date || '').slice(0, 7) || null, (r) => r.total_amount)
    .sort((a, b) => a.name.localeCompare(b.name));
  const tagRows = receipts.flatMap((r) => tagsOf(r).map((t) => ({ t, amt: r.total_amount })));
  const byTag = groupSum(tagRows, (x) => x.t, (x) => x.amt);
  const byFolder = groupSum(
    receipts,
    (r) => (r.collection_id ? folderNames.get(r.collection_id) || null : null),
    (r) => r.total_amount
  );
  const receiptIds = new Set(receipts.map((r) => r.id));
  const myItems = items.filter((i) => receiptIds.has(i.receipt_id));
  const topItems = groupSum(myItems, (i) => i.item_description, (i) => i.total_price).slice(0, 15);
  const biggest = [...receipts]
    .sort((a, b) => (b.total_amount || 0) - (a.total_amount || 0))
    .slice(0, 5)
    .map((r) => ({ vendor: r.vendor_name, date: r.transaction_date, total: r2(r.total_amount || 0), category: r.category }));

  return {
    receipt_count: receipts.length,
    date_range: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    total_spent: r2(total),
    average_receipt: receipts.length ? r2(total / receipts.length) : 0,
    total_tax: r2(receipts.reduce((s, r) => s + (r.tax_amount || 0), 0)),
    total_tip: r2(receipts.reduce((s, r) => s + (r.tip_amount || 0), 0)),
    by_category: byCategory.slice(0, 12),
    by_vendor_top: byVendor.slice(0, 12),
    by_month: byMonth.slice(-18),
    by_tag: byTag.slice(0, 10),
    by_folder: byFolder.slice(0, 10),
    top_items_by_spend: topItems,
    biggest_receipts: biggest,
  };
}

export function buildFacts(
  question: string,
  receipts: AskReceipt[],
  items: AskItem[],
  folderNames: Map<string, string>,
  splits: { receipt_id: string; display_name?: string | null; amount: number }[]
) {
  const period = parsePeriod(question);
  const inPeriod = period
    ? receipts.filter((r) => r.transaction_date >= period.from && r.transaction_date <= period.to)
    : receipts;

  const terms = searchTerms(question);
  const matches = (text: string) => {
    const t = text.toLowerCase();
    return terms.some((term) => t.includes(term));
  };
  // Only treat it as a search when a term actually hits something,
  // otherwise "what did I spend most on" would match nothing useful.
  const matchedReceipts = terms.length
    ? inPeriod.filter(
        (r) =>
          matches(r.vendor_name || '') ||
          matches(r.category || '') ||
          tagsOf(r).some(matches) ||
          (r.collection_id ? matches(folderNames.get(r.collection_id) || '') : false)
      )
    : [];
  const inPeriodIds = new Set(inPeriod.map((r) => r.id));
  const matchedItems = terms.length
    ? items.filter((i) => inPeriodIds.has(i.receipt_id) && (matches(i.item_description || '') || matches(i.category || '')))
    : [];
  const receiptById = new Map(receipts.map((r) => [r.id, r]));

  const owedByPerson = groupSum(splits, (s) => s.display_name || null, (s) => s.amount).slice(0, 10);

  return {
    today: new Date().toISOString().slice(0, 10),
    period_asked: period,
    all_time: summarize(receipts, items, folderNames),
    period: period ? summarize(inPeriod, items, folderNames) : null,
    search: terms.length && (matchedReceipts.length || matchedItems.length)
      ? {
          terms,
          matched_receipt_count: matchedReceipts.length,
          matched_receipt_total: r2(matchedReceipts.reduce((s, r) => s + (r.total_amount || 0), 0)),
          matched_item_count: matchedItems.length,
          matched_item_total: r2(matchedItems.reduce((s, i) => s + (i.total_price || 0), 0)),
          note: 'Receipt total counts whole receipts whose vendor/category/tag matched. Item total counts only matching line items. Prefer the item total when items matched, and say which basis you used.',
          examples: matchedReceipts.slice(0, 8).map((r) => ({
            vendor: r.vendor_name, date: r.transaction_date, total: r2(r.total_amount || 0),
          })),
          item_examples: matchedItems.slice(0, 8).map((i) => ({
            item: i.item_description,
            total: r2(i.total_price || 0),
            vendor: receiptById.get(i.receipt_id)?.vendor_name,
            date: receiptById.get(i.receipt_id)?.transaction_date,
          })),
        }
      : null,
    split_shares_by_person: owedByPerson,
  };
}

export type AskFacts = ReturnType<typeof buildFacts>;

// Template answer used when AI quota is exhausted (or Gemini is down):
// still exact, because every number came from buildFacts.
export function deterministicAnswer(question: string, facts: AskFacts): string {
  const scope = facts.period || facts.all_time;
  const scopeLabel = facts.period_asked ? facts.period_asked.label : 'all time';
  const lines: string[] = [];

  if (facts.search) {
    const s = facts.search;
    if (s.matched_item_count > 0) {
      lines.push(
        `Matching line items total ${money(s.matched_item_total)} across ${s.matched_item_count} items (${scopeLabel}).`
      );
    }
    if (s.matched_receipt_count > 0) {
      lines.push(
        `Whole receipts matching that total ${money(s.matched_receipt_total)} across ${s.matched_receipt_count} receipts (${scopeLabel}).`
      );
    }
  }

  const topCat = scope.by_category[0];
  const topVendor = scope.by_vendor_top[0];
  lines.push(
    `${scopeLabel === 'all time' ? 'All time' : `In the ${scopeLabel}`}: ${money(scope.total_spent)} across ${scope.receipt_count} receipts` +
      (scope.date_range ? ` (${scope.date_range.from} to ${scope.date_range.to})` : '') +
      `, averaging ${money(scope.average_receipt)} per receipt.`
  );
  if (topCat) lines.push(`Biggest category: ${topCat.name} at ${money(topCat.total)} (${topCat.count} receipts).`);
  if (topVendor) lines.push(`Biggest vendor: ${topVendor.name} at ${money(topVendor.total)} (${topVendor.count} receipts).`);
  if (scope.total_tip > 0) lines.push(`Tips total ${money(scope.total_tip)}, tax ${money(scope.total_tax)}.`);
  return lines.join('\n');
}
