'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Receipt, Mail, Lock, ArrowRight, Loader2, ScanFace, Briefcase, User } from 'lucide-react';
import { SavedAccount, listSavedAccounts, saveSessionToVault, switchAndReload } from '@/lib/accounts';
import { friendlyPasskeyError, passkeySupported } from '@/lib/passkey';

export default function LoginPage() {
  const router = useRouter();
  const supabase = createClient();

  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [magicBusy, setMagicBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [saved, setSaved] = useState<SavedAccount[]>([]);
  const [switchBusy, setSwitchBusy] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const isAdding = params.get('add') === '1';
    setAdding(isAdding);
    const accounts = listSavedAccounts();
    setSaved(accounts);
    // Default the new account to whichever label is not taken yet.
    setLabel(
      accounts.some((a) => a.label.toLowerCase() === 'personal') &&
        !accounts.some((a) => a.label.toLowerCase() === 'business')
        ? 'Business'
        : 'Personal'
    );
  }, []);

  // If Face ID picks an already-saved account, keep its label.
  const capture = (session: any) => {
    const already = listSavedAccounts().some((a) => a.userId === session?.user?.id);
    saveSessionToVault(session, adding && !already ? label : undefined);
  };

  const quickSwitch = async (account: SavedAccount) => {
    setErrorMsg(null);
    setSwitchBusy(account.userId);
    try {
      await switchAndReload(supabase, account.userId);
    } catch (err: any) {
      setSwitchBusy(null);
      setErrorMsg(err?.message || 'Could not switch. Sign in below to re-save this account.');
    }
  };

  // Discoverable credential: no email/username entry, Face ID picks
  // the account from the passkey stored on this device.
  const handlePasskey = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    if (!passkeySupported()) {
      setErrorMsg('This browser does not support passkeys. Use Safari/Chrome, or sign in with your password.');
      return;
    }
    setPasskeyBusy(true);
    try {
      const { data, error } = await supabase.auth.signInWithPasskey();
      if (error) throw error;
      if (!data.session) throw new Error('No session returned.');
      capture(data.session);
      router.push('/');
      router.refresh();
    } catch (err: any) {
      setErrorMsg(friendlyPasskeyError(err));
    } finally {
      setPasskeyBusy(false);
    }
  };

  const handleMagicLink = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    if (!email.trim()) {
      setErrorMsg('Enter your email first, then tap Email me a sign-in link.');
      return;
    }
    setMagicBusy(true);
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { emailRedirectTo: `${window.location.origin}/` },
      });
      if (error) throw error;
      setSuccessMsg('Check your email for the sign-in link.');
    } catch (err: any) {
      setErrorMsg(err.message || 'Could not send the sign-in link.');
    } finally {
      setMagicBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      if (isSignUp) {
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
        });
        if (error) throw error;
        if (data.session) {
          capture(data.session);
          router.push('/');
          router.refresh();
        } else {
          setSuccessMsg('Check your email for the confirmation link to activate your account!');
        }
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (error) throw error;
        if (data.session) capture(data.session);
        router.push('/');
        router.refresh();
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Authentication failed. Please check your credentials.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-[80vh] flex items-center justify-center py-12 px-4 sm:px-6">
      <div className="max-w-md w-full space-y-8 bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 shadow-xl">
        {/* Header */}
        <div className="text-center">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-emerald-600 text-white shadow-md mb-4">
            <Receipt className="w-8 h-8" />
          </div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">
            {adding ? 'Add another account' : isSignUp ? 'Create your account' : 'Welcome back'}
          </h2>
          <p className="text-sm text-slate-500 mt-1">
            {adding
              ? 'Sign in to the other account once. Both stay saved on this device, switch from the header with no password.'
              : isSignUp
                ? 'Start tracking your shopping receipts with AI'
                : 'Sign in to access your receipts and expense dashboard'}
          </p>
        </div>

        {/* Alerts */}
        {errorMsg && (
          <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm">
            {errorMsg}
          </div>
        )}
        {successMsg && (
          <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm">
            {successMsg}
          </div>
        )}

        {saved.length > 0 && !isSignUp && (
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Saved on this device
            </p>
            {saved.map((account) => (
              <button
                key={account.userId}
                type="button"
                onClick={() => quickSwitch(account)}
                disabled={switchBusy !== null}
                className="flex w-full items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left transition hover:bg-slate-100 disabled:opacity-60"
              >
                {account.label.toLowerCase().includes('business') ? (
                  <Briefcase className="h-4 w-4 flex-shrink-0 text-amber-700" />
                ) : (
                  <User className="h-4 w-4 flex-shrink-0 text-emerald-700" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-900">{account.label}</span>
                  <span className="block truncate text-xs text-slate-400">{account.email}</span>
                </span>
                {switchBusy === account.userId && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
              </button>
            ))}
          </div>
        )}

        {adding && !isSignUp && (
          <div>
            <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-slate-700">
              Label for this account
            </label>
            <div className="mb-2 grid grid-cols-2 gap-2">
              {['Personal', 'Business'].map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setLabel(option)}
                  className={`flex min-h-11 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold transition ${
                    label === option
                      ? option === 'Business'
                        ? 'border-amber-300 bg-amber-50 text-amber-900'
                        : 'border-emerald-300 bg-emerald-50 text-emerald-900'
                      : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  {option === 'Business' ? <Briefcase className="h-4 w-4" /> : <User className="h-4 w-4" />}
                  {option}
                </button>
              ))}
            </div>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Or type your own label"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-base focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
            />
          </div>
        )}

        {!isSignUp && (
          <div className="space-y-3">
            <button
              type="button"
              onClick={handlePasskey}
              disabled={passkeyBusy || loading}
              className="w-full py-3.5 px-4 bg-slate-900 hover:bg-slate-800 text-white font-semibold rounded-xl shadow-md transition flex items-center justify-center gap-2 disabled:opacity-60"
            >
              {passkeyBusy ? <Loader2 className="w-5 h-5 animate-spin" /> : <ScanFace className="w-5 h-5" />}
              <span>Sign in with Face ID</span>
            </button>
            <p className="text-center text-xs text-slate-400">
              No email or password. First time? Sign in below once, then add Face ID in Settings.
            </p>
            <div className="flex items-center gap-3 text-xs text-slate-400">
              <span className="h-px flex-1 bg-slate-200" /> or with password <span className="h-px flex-1 bg-slate-200" />
            </div>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Email Address
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                <Mail className="w-4 h-4" />
              </div>
              <input
                type="email"
                autoComplete="email"
                inputMode="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 transition"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Password
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                <Lock className="w-4 h-4" />
              </div>
              <input
                type="password"
                autoComplete={isSignUp ? 'new-password' : 'current-password'}
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 transition"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full mt-2 py-3 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-xl shadow-md transition flex items-center justify-center gap-2 disabled:opacity-60"
          >
            {loading ? (
              <Loader2 className="w-5 h-5 animate-spin" />
            ) : (
              <>
                <span>{isSignUp ? 'Create Account' : 'Sign In'}</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
          {!isSignUp && (
            <button
              type="button"
              onClick={handleMagicLink}
              disabled={magicBusy || loading}
              className="w-full py-2.5 px-4 text-sm font-semibold text-emerald-700 hover:bg-emerald-50 rounded-xl transition disabled:opacity-60"
            >
              {magicBusy ? 'Sending link…' : 'Email me a sign-in link instead'}
            </button>
          )}
        </form>

        {/* Toggle Login / Signup */}
        <div className="pt-4 border-t border-slate-100 text-center text-sm text-slate-500">
          {isSignUp ? (
            <p>
              Already have an account?{' '}
              <button
                type="button"
                onClick={() => {
                  setIsSignUp(false);
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                className="font-semibold text-emerald-600 hover:text-emerald-700 underline"
              >
                Sign In
              </button>
            </p>
          ) : (
            <p>
              Don&apos;t have an account?{' '}
              <button
                type="button"
                onClick={() => {
                  setIsSignUp(true);
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                className="font-semibold text-emerald-600 hover:text-emerald-700 underline"
              >
                Sign Up
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
