// Receipt writes that survive missing `tags` / `tip_amount` columns.
//
// Features shipped in code before their columns existed in Supabase, so
// inserts/updates failed with "Could not find the 'tags' column of 'receipts'
// in the schema cache". Until the migration in schema.sql is run, retry
// without the missing columns and stash their values in raw_ocr_json so
// they aren't lost.
//
// PostgREST names only ONE missing column per error, so stripping just
// the named column isn't enough when both are missing: the retry then
// fails on the other one and that error surfaces to the user. Strip
// every optional column present on the first schema-cache error, and
// loop in case a later attempt still reports one.

const OPTIONAL_COLUMNS = ['tags', 'tip_amount', 'collection_id', 'paid_by_member_id', 'paid_by_email'] as const;

function isMissingColumnError(error: any): boolean {
  if (!error) return false;
  const message = String(error.message || '');
  return (
    error.code === 'PGRST204' ||
    /schema cache/i.test(message) ||
    /could not find the '.+' column/i.test(message)
  );
}

function stripOptional(payload: Record<string, any>) {
  const rest = { ...payload };
  const stash: Record<string, any> = {};
  for (const col of OPTIONAL_COLUMNS) {
    if (col in rest) {
      stash[col] = rest[col] ?? null;
      delete rest[col];
    }
  }
  return { rest, stash };
}

function hasOptional(payload: Record<string, any>): boolean {
  return OPTIONAL_COLUMNS.some((col) => col in payload);
}

/** Tags from the column, or the raw_ocr_json stash pre-migration. */
export function getReceiptTags(receipt: any): string[] {
  if (Array.isArray(receipt?.tags) && receipt.tags.length > 0) return receipt.tags;
  if (Array.isArray(receipt?.raw_ocr_json?.tags)) return receipt.raw_ocr_json.tags;
  return receipt?.tags || [];
}

export async function insertReceipt(supabase: any, payload: Record<string, any>) {
  let current = payload;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await supabase.from('receipts').insert(current).select().single();
    if (!result.error || !isMissingColumnError(result.error) || !hasOptional(current)) {
      return result;
    }
    const { rest, stash } = stripOptional(current);
    current = {
      ...rest,
      raw_ocr_json: { ...(rest.raw_ocr_json || {}), ...stash },
    };
  }
  return supabase.from('receipts').insert(current).select().single();
}

export async function updateReceipt(
  supabase: any,
  id: string,
  payload: Record<string, any>
) {
  let current = payload;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await supabase.from('receipts').update(current).eq('id', id);
    if (!result.error || !isMissingColumnError(result.error) || !hasOptional(current)) {
      return result;
    }
    const { rest, stash } = stripOptional(current);
    // Preserve the values inside raw_ocr_json until the columns exist.
    // Payload raw_ocr_json (e.g. fresh reprocess results) wins over the
    // stored copy; stashed optional columns ride on top.
    const { data: existing } = await supabase
      .from('receipts')
      .select('raw_ocr_json')
      .eq('id', id)
      .single();
    current = {
      ...rest,
      raw_ocr_json: {
        ...(existing?.raw_ocr_json || {}),
        ...(rest.raw_ocr_json || {}),
        ...stash,
      },
    };
  }
  return supabase.from('receipts').update(current).eq('id', id);
}
