// Receipt writes that survive a missing `tags` column.
//
// The tags feature shipped in code before the column existed in Supabase, so
// inserts/updates failed with "Could not find the 'tags' column of 'receipts'
// in the schema cache". Until the migration in schema.sql is run, retry
// without the column and stash the tags in raw_ocr_json so they aren't lost.

function isMissingTagsColumn(error: any): boolean {
  if (!error) return false;
  const message = String(error.message || '');
  return (
    error.code === 'PGRST204' ||
    (message.includes("'tags'") && message.includes('schema cache')) ||
    message.includes('column receipts.tags does not exist')
  );
}

export async function insertReceipt(supabase: any, payload: Record<string, any>) {
  const result = await supabase.from('receipts').insert(payload).select().single();
  if (!result.error || !isMissingTagsColumn(result.error) || !('tags' in payload)) {
    return result;
  }
  const { tags, ...rest } = payload;
  return supabase
    .from('receipts')
    .insert({
      ...rest,
      raw_ocr_json: { ...(rest.raw_ocr_json || {}), tags: tags ?? null },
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
  if (!result.error || !isMissingTagsColumn(result.error) || !('tags' in payload)) {
    return result;
  }
  const { tags, ...rest } = payload;
  // Preserve the tags inside raw_ocr_json until the column exists.
  const { data: existing } = await supabase
    .from('receipts')
    .select('raw_ocr_json')
    .eq('id', id)
    .single();
  return supabase
    .from('receipts')
    .update({
      ...rest,
      raw_ocr_json: { ...(existing?.raw_ocr_json || {}), tags: tags ?? null },
    })
    .eq('id', id);
}
