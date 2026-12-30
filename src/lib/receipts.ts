// Receipt writes that survive missing `tags` / `tip_amount` columns.
//
// Features shipped in code before their columns existed in Supabase, so
// inserts/updates failed with "Could not find the 'tags' column of 'receipts'
// in the schema cache". Until the migration in schema.sql is run, retry
// without the missing columns and stash their values in raw_ocr_json so
// they aren't lost.

const OPTIONAL_COLUMNS = ['tags', 'tip_amount'] as const;

function missingOptionalColumns(error: any, payload: Record<string, any>): string[] {
  if (!error) return [];
  const message = String(error.message || '');
  return OPTIONAL_COLUMNS.filter(
    (col) =>
      col in payload &&
      (message.includes(`'${col}'`) || message.includes(`receipts.${col}`))
  );
}

function stripOptional(payload: Record<string, any>, cols: string[]) {
  const rest = { ...payload };
  const stash: Record<string, any> = {};
  for (const col of cols) {
    stash[col] = rest[col] ?? null;
    delete rest[col];
  }
  return { rest, stash };
}

export async function insertReceipt(supabase: any, payload: Record<string, any>) {
  const result = await supabase.from('receipts').insert(payload).select().single();
  const missing = missingOptionalColumns(result.error, payload);
  if (!result.error || missing.length === 0) return result;
  const { rest, stash } = stripOptional(payload, missing);
  return supabase
    .from('receipts')
    .insert({
      ...rest,
      raw_ocr_json: { ...(rest.raw_ocr_json || {}), ...stash },
    })
    .select()
    .single();
}

export async function updateReceipt(
  supabase: any,
  id: string,
  payload: Record<string, any>
) {
  const result = await supabase.from('receipts').update(payload).eq('id', id);
  const missing = missingOptionalColumns(result.error, payload);
  if (!result.error || missing.length === 0) return result;
  const { rest, stash } = stripOptional(payload, missing);
  // Preserve the values inside raw_ocr_json until the columns exist.
  const { data: existing } = await supabase
    .from('receipts')
    .select('raw_ocr_json')
    .eq('id', id)
    .single();
  return supabase
    .from('receipts')
    .update({
      ...rest,
      // Payload raw_ocr_json (e.g. fresh reprocess results) wins over
      // the stored copy; stashed optional columns ride on top.
      raw_ocr_json: {
        ...(existing?.raw_ocr_json || {}),
        ...(rest.raw_ocr_json || {}),
        ...stash,
      },
    })
    .eq('id', id);
}
