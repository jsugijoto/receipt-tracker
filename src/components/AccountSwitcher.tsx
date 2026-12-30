'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import {
  ACCOUNTS_CHANGED_EVENT,
  SavedAccount,
  captureCurrentAccount,
  listSavedAccounts,
  saveSessionToVault,
  signOutAccount,
  signOutAllAccounts,
  switchAndReload,
} from '@/lib/accounts';
import { Briefcase, Check, ChevronDown, Loader2, LogOut, Plus, User } from 'lucide-react';

function labelIcon(label: string) {
  return label.toLowerCase().includes('business') ? Briefcase : User;
}

/**
 * Header account switcher: shows the active account label
 * (Personal / Business) and swaps saved sessions with one tap.
 * Also owns capturing the active session into the vault, including
 * after token refreshes, so both accounts stay switchable.
 */
export default function AccountSwitcher({ compact = false }: { compact?: boolean }) {
  const router = useRouter();
  const supabase = createClient();
  const [accounts, setAccounts] = useState<SavedAccount[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const refresh = async () => {
    const { data } = await supabase.auth.getSession();
    if (data?.session) saveSessionToVault(data.session);
    setActiveId(data?.session?.user?.id ?? null);
    setAccounts(listSavedAccounts());
  };

  useEffect(() => {
    refresh();
    const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
      // Keep the vault's tokens fresh (refresh rotation) and remember
      // an account the moment it signs in, passkey included.
      if (session && (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION')) {
        saveSessionToVault(session);
      }
      setActiveId(session?.user?.id ?? null);
      setAccounts(listSavedAccounts());
    });
    const onChanged = () => setAccounts(listSavedAccounts());
    window.addEventListener(ACCOUNTS_CHANGED_EVENT, onChanged);
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => {
      listener.subscription.unsubscribe();
      window.removeEventListener(ACCOUNTS_CHANGED_EVENT, onChanged);
      document.removeEventListener('mousedown', onClick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const active = accounts.find((a) => a.userId === activeId) || null;
  if (!activeId) return null;

  const doSwitch = async (account: SavedAccount) => {
    if (account.userId === activeId) {
      setOpen(false);
      return;
    }
    setBusy(account.userId);
    setError(null);
    try {
      await switchAndReload(supabase, account.userId);
    } catch (err: any) {
      setBusy(null);
      setError(err?.message || 'Could not switch accounts.');
    }
  };

  const addAccount = async () => {
    // Stash the current account, then sign in as the other one.
    // The vault keeps both; sign-in does not sign this one out.
    await captureCurrentAccount(supabase).catch(() => null);
    router.push('/login?add=1');
  };

  const signOutThis = async () => {
    setBusy('signout');
    const dest = await signOutAccount(supabase, activeId);
    if (dest === 'login') {
      router.push('/login');
      router.refresh();
    }
  };

  const signOutAll = async () => {
    if (!window.confirm('Sign out of all saved accounts on this device?')) return;
    setBusy('signout-all');
    await signOutAllAccounts(supabase);
    router.push('/login');
    router.refresh();
  };

  const ActiveIcon = labelIcon(active?.label || '');

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => {
          setOpen((v) => !v);
          setError(null);
          refresh();
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        title={active ? `${active.label} · ${active.email}` : 'Switch account'}
        className={`flex min-h-11 items-center gap-1.5 rounded-full border px-3 py-2 text-sm font-semibold transition ${
          active?.label.toLowerCase().includes('business')
            ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
            : 'border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
        }`}
      >
        <ActiveIcon className="h-4 w-4 flex-shrink-0" />
        <span className="max-w-[110px] truncate">{active?.label || 'Account'}</span>
        <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 opacity-60" />
      </button>

      {open && (
        <div
          role="menu"
          className={`absolute ${compact ? 'right-0' : 'right-0'} top-[calc(100%+8px)] z-50 w-72 rounded-2xl border border-slate-200 bg-white p-2 shadow-xl`}
        >
          <p className="px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Switch account
          </p>
          {accounts.map((account) => {
            const Icon = labelIcon(account.label);
            const isActive = account.userId === activeId;
            return (
              <button
                key={account.userId}
                onClick={() => doSwitch(account)}
                disabled={busy !== null}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition disabled:opacity-60 ${
                  isActive ? 'bg-emerald-50' : 'hover:bg-slate-50 active:bg-slate-100'
                }`}
              >
                <span
                  className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full ${
                    account.label.toLowerCase().includes('business')
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-emerald-100 text-emerald-800'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-900">
                    {account.label}
                    {account.displayName ? ` · ${account.displayName}` : ''}
                  </span>
                  <span className="block truncate text-xs text-slate-400">{account.email}</span>
                </span>
                {busy === account.userId ? (
                  <Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-slate-400" />
                ) : isActive ? (
                  <Check className="h-4 w-4 flex-shrink-0 text-emerald-600" />
                ) : null}
              </button>
            );
          })}

          {error && (
            <p className="mx-1 mt-1 rounded-xl bg-rose-50 px-2.5 py-2 text-xs leading-relaxed text-rose-700">
              {error}{' '}
              <button onClick={addAccount} className="font-semibold underline">
                Sign in again
              </button>
            </p>
          )}

          <div className="mt-1 border-t border-slate-100 pt-1">
            <button
              onClick={addAccount}
              disabled={busy !== null}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
            >
              <Plus className="h-4 w-4 text-emerald-700" /> Add another account
            </button>
            <button
              onClick={signOutThis}
              disabled={busy !== null}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
            >
              <LogOut className="h-4 w-4 text-slate-400" />
              Sign out of {active?.label || 'this account'}
              {accounts.length > 1 ? ' (switches to the other)' : ''}
            </button>
            {accounts.length > 1 && (
              <button
                onClick={signOutAll}
                disabled={busy !== null}
                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-sm font-medium text-rose-600 transition hover:bg-rose-50 disabled:opacity-60"
              >
                <LogOut className="h-4 w-4" /> Sign out of all accounts
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
