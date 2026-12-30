// Easy switching between saved accounts (e.g. Personal / Business).
//
// How it works: Supabase keeps ONE active session in cookies (that is
// what the server routes read). When you sign in, we also stash that
// session's tokens in a local "vault" in localStorage, keyed by user
// id, with a label. Switching = capture the current session back into
// the vault, then auth.setSession() with the other account's tokens,
// which rewrites the cookies. A full page reload after switching
// purges every bit of the previous account's data from memory/React
// state, so nothing leaks across accounts.
//
// Security note: vault tokens live in localStorage, so any script
// running on this origin could read them (XSS). That is the same
// exposure the active session already has here: the browser client
// stores it in JS-readable cookies, not httpOnly. Still, only save
// accounts on your own device, and use "Sign out of all accounts" on
// a shared one. Signing out removes the tokens from this device; it
// does not revoke them server-side (scope: 'local'), so other devices
// stay signed in.

export interface SavedAccount {
  userId: string;
  email: string;
  label: string;
  displayName: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  updatedAt: number;
}

const VAULT_KEY = 'rt-saved-accounts-v1';
export const ACCOUNTS_CHANGED_EVENT = 'rt-accounts-changed';

function emitChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED_EVENT));
  }
}

export function listSavedAccounts(): SavedAccount[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = JSON.parse(localStorage.getItem(VAULT_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (a) => a && a.userId && a.accessToken && a.refreshToken
    ) as SavedAccount[];
  } catch {
    return [];
  }
}

function writeVault(accounts: SavedAccount[]) {
  try {
    localStorage.setItem(VAULT_KEY, JSON.stringify(accounts));
  } catch {
    // storage full/blocked: switching just won't persist
  }
  emitChanged();
}

function defaultLabel(accounts: SavedAccount[]): string {
  if (accounts.length === 0) return 'Personal';
  if (!accounts.some((a) => a.label.toLowerCase() === 'business')) return 'Business';
  return `Account ${accounts.length + 1}`;
}

/** Stash a session in the vault, keeping any label already chosen. */
export function saveSessionToVault(session: any, label?: string): SavedAccount | null {
  const user = session?.user;
  if (!user?.id || !session.access_token || !session.refresh_token) return null;
  const accounts = listSavedAccounts();
  const existing = accounts.find((a) => a.userId === user.id);
  const account: SavedAccount = {
    userId: user.id,
    email: user.email || existing?.email || '',
    label: (label || existing?.label || defaultLabel(accounts)).trim().slice(0, 40),
    displayName:
      (user.user_metadata?.display_name || '').trim() || existing?.displayName || '',
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
    expiresAt: session.expires_at ?? null,
    updatedAt: Date.now(),
  };
  writeVault([...accounts.filter((a) => a.userId !== user.id), account]);
  return account;
}

/** Capture whoever is signed in right now into the vault. */
export async function captureCurrentAccount(
  supabase: any,
  label?: string
): Promise<SavedAccount | null> {
  const { data } = await supabase.auth.getSession();
  if (!data?.session) return null;
  return saveSessionToVault(data.session, label);
}

export function setAccountLabel(userId: string, label: string) {
  const clean = label.trim().slice(0, 40);
  if (!clean) return;
  writeVault(
    listSavedAccounts().map((a) => (a.userId === userId ? { ...a, label: clean } : a))
  );
}

export function removeSavedAccount(userId: string) {
  writeVault(listSavedAccounts().filter((a) => a.userId !== userId));
}

/** Drop per-account browser caches so nothing carries across a switch. */
export async function clearAccountCaches() {
  try {
    sessionStorage.clear();
  } catch {}
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {}
}

/**
 * Switch the active session to a saved account, no password needed.
 * Throws if that account's saved session has expired/been revoked;
 * the caller should send the user to sign in again (passkey works).
 */
export async function switchToAccount(
  supabase: any,
  userId: string,
  opts: { captureCurrent?: boolean } = {}
): Promise<SavedAccount> {
  if (opts.captureCurrent !== false) {
    await captureCurrentAccount(supabase).catch(() => null);
  }
  const target = listSavedAccounts().find((a) => a.userId === userId);
  if (!target) throw new Error('That account is not saved on this device.');

  const { data, error } = await supabase.auth.setSession({
    access_token: target.accessToken,
    refresh_token: target.refreshToken,
  });
  if (error || !data?.session || data.session.user?.id !== userId) {
    throw new Error(
      `Saved sign-in for ${target.label} (${target.email}) expired. Sign in again to re-save it.`
    );
  }
  // Refresh tokens rotate: stash the fresh pair.
  const saved = saveSessionToVault(data.session, target.label) || target;
  await clearAccountCaches();
  return saved;
}

/** Switch, then hard-reload home so no old-account state survives. */
export async function switchAndReload(supabase: any, userId: string) {
  await switchToAccount(supabase, userId);
  window.location.assign('/');
}

/**
 * Sign one account out on this device. If it is the active one and
 * another saved account exists, switch to that instead of logging
 * all the way out. Returns where the UI should go next.
 */
export async function signOutAccount(
  supabase: any,
  userId: string
): Promise<'switched' | 'stayed' | 'login'> {
  const { data } = await supabase.auth.getSession();
  const activeId = data?.session?.user?.id;
  removeSavedAccount(userId);
  if (activeId !== userId) return 'stayed'; // inactive: just forget it
  const next = listSavedAccounts()[0];
  if (next) {
    try {
      await switchToAccount(supabase, next.userId, { captureCurrent: false });
      await clearAccountCaches();
      window.location.assign('/');
      return 'switched';
    } catch {
      // fall through to a clean sign-out
    }
  }
  await supabase.auth.signOut({ scope: 'local' }).catch(() => null);
  await clearAccountCaches();
  return 'login';
}

/** Forget every saved account on this device and sign out. */
export async function signOutAllAccounts(supabase: any) {
  writeVault([]);
  await supabase.auth.signOut({ scope: 'local' }).catch(() => null);
  await clearAccountCaches();
}
