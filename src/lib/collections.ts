// Collections (folders) for trips/projects, e.g. a "Japan" folder.
// One primary collection per receipt via receipts.collection_id; tags
// stay as flexible labels on top. Until schema.sql section 11 runs,
// fetches fail soft (no folders shown) and writes stash the id in
// raw_ocr_json through lib/receipts.ts.

import type { Receipt } from '@/lib/types';

export interface Collection {
  id: string;
  user_id: string;
  name: string;
  emoji?: string | null;
  created_at: string;
}

export interface CollectionStats {
  total: number;
  count: number;
  from: string | null;
  to: string | null;
}

/** Folder id from the column, or the raw_ocr_json stash pre-migration. */
export function getReceiptCollectionId(receipt: any): string | null {
  return receipt?.collection_id || receipt?.raw_ocr_json?.collection_id || null;
}

export function collectionStats(receipts: Receipt[], collectionId: string): CollectionStats {
  const mine = receipts.filter((r) => getReceiptCollectionId(r) === collectionId);
  const dates = mine.map((r) => r.transaction_date).sort();
  return {
    total: mine.reduce((s, r) => s + Number(r.total_amount || 0), 0),
    count: mine.length,
    from: dates[0] || null,
    to: dates[dates.length - 1] || null,
  };
}

/** All folders for the signed-in user; [] if table not migrated yet. */
export async function fetchCollections(supabase: any): Promise<Collection[]> {
  const { data, error } = await supabase
    .from('collections')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) return [];
  return data || [];
}

export async function createCollection(
  supabase: any,
  name: string
): Promise<{ collection?: Collection; error?: string }> {
  const trimmed = name.trim();
  if (!trimmed) return { error: 'Give the folder a name first.' };
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: 'Not signed in.' };
  const { data, error } = await supabase
    .from('collections')
    .insert({ user_id: user.id, name: trimmed })
    .select()
    .single();
  if (error) {
    return {
      error: /schema cache|does not exist|relation/i.test(error.message || '')
        ? 'Folders need the database update (schema.sql section 11) before they can be created.'
        : error.message,
    };
  }
  // Owner membership row so balances/sharing include the owner.
  await supabase.from('collection_members').insert({
    collection_id: data.id,
    user_id: user.id,
    email: user.email,
    role: 'owner',
    status: 'accepted',
  });
  return { collection: data };
}

export async function renameCollection(supabase: any, id: string, name: string) {
  const trimmed = name.trim();
  if (!trimmed) return { error: { message: 'Name cannot be empty.' } };
  return supabase.from('collections').update({ name: trimmed }).eq('id', id);
}

/** Deleting a folder keeps its receipts; collection_id nulls via FK. */
export async function deleteCollection(supabase: any, id: string) {
  return supabase.from('collections').delete().eq('id', id);
}
