// Invite-only gate for AI routes (schema.sql section 16). Public
// sign-up can stay on so friends can make accounts, but only
// allowlisted / folder-invited confirmed emails may spend the
// shared free Gemini quota. Fails closed if the RPC is missing.
export async function isAllowedUser(supabase: any): Promise<boolean> {
  try {
    const { data, error } = await supabase.rpc('is_allowed_user');
    return !error && data === true;
  } catch {
    return false;
  }
}

export const NOT_ALLOWED_MESSAGE =
  'This account is not on the invite list yet. Ask Jonathan to invite your email to a folder first.';
