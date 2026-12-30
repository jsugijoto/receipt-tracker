// Profile display name: shown instead of email in folder members,
// paid-by, splits and balances. Stored in auth metadata + profiles
// table, and stamped onto my collection_members rows so other
// members see the name too (same pattern as Venmo username).

const KNOWN_NAMES: Record<string, string> = {
  'j2sugijoto@gmail.com': 'Jonathan',
  'jonathan.sugijoto@gmail.com': 'Jonathan',
};

/** Friendly name for an email when no display name is set yet. */
export function nameFromEmail(email?: string | null): string {
  if (!email) return 'Member';
  const lower = email.toLowerCase();
  if (KNOWN_NAMES[lower]) return KNOWN_NAMES[lower];
  if (lower.includes('sugijoto')) return 'Jonathan';
  const local = lower.split('@')[0].replace(/[0-9]+$/g, '');
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length === 0) return 'Member';
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
}

export function resolveDisplayName(user: any): string {
  const saved = (user?.user_metadata?.display_name || '').trim();
  if (saved) return saved;
  return nameFromEmail(user?.email);
}

/**
 * Save my display name everywhere it shows: auth metadata, profiles
 * row (best-effort pre-migration), and all my folder member rows.
 */
export async function saveDisplayName(
  supabase: any,
  user: any,
  raw: string
): Promise<{ name: string; error?: string }> {
  const name = raw.trim().slice(0, 60);
  if (!name) return { name: '', error: 'Name cannot be empty.' };
  const { error } = await supabase.auth.updateUser({ data: { display_name: name } });
  if (error) return { name, error: error.message };
  if (user?.id) {
    await supabase
      .from('profiles')
      .upsert({ id: user.id, email: user.email || null, display_name: name });
    await supabase
      .from('collection_members')
      .update({ display_name: name })
      .eq('user_id', user.id);
    if (user.email) {
      await supabase
        .from('collection_members')
        .update({ display_name: name })
        .ilike('email', user.email)
        .is('user_id', null);
    }
  }
  return { name };
}

/** On sign-in, stamp a default name (Jonathan for his emails) if unset. */
export async function syncMyDisplayName(supabase: any, user: any): Promise<string> {
  const name = resolveDisplayName(user);
  if (!(user?.user_metadata?.display_name || '').trim()) {
    await saveDisplayName(supabase, user, name).catch(() => null);
  } else if (user?.id) {
    // Keep member rows in step even if name was set on another device.
    await supabase
      .from('collection_members')
      .update({ display_name: name })
      .eq('user_id', user.id)
      .neq('display_name', name)
      .then(() => null, () => null);
  }
  return name;
}
