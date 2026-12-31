'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Receipt } from '@/lib/types';
import { displayTip } from '@/lib/tip';
import { getReceiptTags } from '@/lib/receipts';
import { freeDailyLimit, pacificDayStart, pacificMonthStart } from '@/lib/usage';
import { normalizeVenmoUsername } from '@/lib/venmo';
import { resolveDisplayName, saveDisplayName, syncMyDisplayName } from '@/lib/profile';
import { useBatchDecode, confirmDecode } from '@/lib/useBatchDecode';
import { receiptNeedsDecode } from '@/lib/decodeDetect';
import { friendlyPasskeyError, passkeySupported } from '@/lib/passkey';
import {
  ACCOUNTS_CHANGED_EVENT,
  SavedAccount,
  captureCurrentAccount,
  listSavedAccounts,
  setAccountLabel,
  signOutAccount,
  signOutAllAccounts,
  switchAndReload,
} from '@/lib/accounts';

const QUOTA_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it'];
import {
  User,
  LogOut,
  Download,
  DatabaseBackup,
  ReceiptText,
  Sparkles,
  HeartPulse,
  Palette,
  Mail,
  Wallet,
  RefreshCw,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  ScanFace,
  Trash2,
  Briefcase,
  Plus,
  Check,
  ArrowLeftRight,
} from 'lucide-react';

function fmt(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

export default function SettingsPage() {
  const router = useRouter();
  const supabase = createClient();
  const [email, setEmail] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [loading, setLoading] = useState(true);
  const [ping, setPing] = useState<'checking' | 'healthy' | 'down'>('checking');
  const [pingAt, setPingAt] = useState<string | null>(null);
  const [usage, setUsage] = useState<Record<string, { today: number; month: number }> | null>(null);
  const [usageMissing, setUsageMissing] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [venmo, setVenmo] = useState('');
  const [venmoSaved, setVenmoSaved] = useState<string | null>(null);
  const [venmoBusy, setVenmoBusy] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [nameSaved, setNameSaved] = useState<string | null>(null);
  const [nameBusy, setNameBusy] = useState(false);
  const [authUser, setAuthUser] = useState<any>(null);
  const [passkeys, setPasskeys] = useState<any[] | null>(null);
  const [passkeyMsg, setPasskeyMsg] = useState<string | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [savedAccounts, setSavedAccounts] = useState<SavedAccount[]>([]);
  const [labelDrafts, setLabelDrafts] = useState<Record<string, string>>({});
  const [accountBusy, setAccountBusy] = useState<string | null>(null);
  const [accountMsg, setAccountMsg] = useState<string | null>(null);

  const refreshAccounts = () => {
    const accounts = listSavedAccounts();
    setSavedAccounts(accounts);
    setLabelDrafts(Object.fromEntries(accounts.map((a) => [a.userId, a.label])));
  };

  useEffect(() => {
    captureCurrentAccount(supabase).catch(() => null).finally(refreshAccounts);
    window.addEventListener(ACCOUNTS_CHANGED_EVENT, refreshAccounts);
    return () => window.removeEventListener(ACCOUNTS_CHANGED_EVENT, refreshAccounts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchAccount = async (account: SavedAccount) => {
    setAccountBusy(account.userId);
    setAccountMsg(null);
    try {
      await switchAndReload(supabase, account.userId);
    } catch (err: any) {
      setAccountBusy(null);
      setAccountMsg(err?.message || 'Could not switch accounts.');
    }
  };

  const addAccount = async () => {
    await captureCurrentAccount(supabase).catch(() => null);
    router.push('/login?add=1');
  };

  const signOutOne = async (account: SavedAccount) => {
    if (!window.confirm(`Sign out of ${account.label} (${account.email}) on this device?`)) return;
    setAccountBusy(account.userId);
    const dest = await signOutAccount(supabase, account.userId);
    if (dest === 'login') {
      router.push('/login');
      router.refresh();
    } else {
      setAccountBusy(null);
      refreshAccounts();
    }
  };

  const signOutAll = async () => {
    if (!window.confirm('Sign out of all saved accounts on this device?')) return;
    setAccountBusy('all');
    await signOutAllAccounts(supabase);
    router.push('/login');
    router.refresh();
  };

  const loadPasskeys = async () => {
    try {
      const { data, error } = await supabase.auth.passkey.list();
      if (error) throw error;
      setPasskeys(data || []);
    } catch (err: any) {
      setPasskeys([]);
      setPasskeyMsg(friendlyPasskeyError(err));
    }
  };

  const addPasskey = async () => {
    setPasskeyMsg(null);
    if (!passkeySupported()) {
      setPasskeyMsg('This browser does not support passkeys. Open the app in Safari (iPhone) or Chrome and try again.');
      return;
    }
    setPasskeyBusy(true);
    try {
      const { error } = await supabase.auth.registerPasskey();
      if (error) throw error;
      setPasskeyMsg('Face ID is set up. Sign out and use Sign in with Face ID, no email or password.');
      await loadPasskeys();
    } catch (err: any) {
      setPasskeyMsg(friendlyPasskeyError(err));
    } finally {
      setPasskeyBusy(false);
    }
  };

  const removePasskey = async (id: string) => {
    if (!window.confirm('Delete this passkey? That device will need your password to sign in.')) return;
    setPasskeyBusy(true);
    try {
      const { error } = await supabase.auth.passkey.delete({ passkeyId: id });
      if (error) throw error;
      setPasskeyMsg('Passkey deleted.');
      await loadPasskeys();
    } catch (err: any) {
      setPasskeyMsg(friendlyPasskeyError(err));
    } finally {
      setPasskeyBusy(false);
    }
  };

  useEffect(() => {
    (async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        router.push('/login');
        return;
      }
      setEmail(user.email ?? null);
      setUserId(user.id);
      setVenmo(user.user_metadata?.venmo_username || '');
      setAuthUser(user);
      setDisplayName(resolveDisplayName(user));
      syncMyDisplayName(supabase, user).then(setDisplayName).catch(() => null);
      const { data } = await supabase
        .from('receipts')
        .select('*')
        .order('transaction_date', { ascending: false });
      if (data) setReceipts(data as Receipt[]);
      setLoading(false);
      loadPasskeys();

      // Per-model AI usage today / this month (Pacific). Missing table
      // just means the schema.sql section 10 migration hasn't run yet.
      const counts: Record<string, { today: number; month: number }> = {};
      let missing = false;
      for (const model of QUOTA_MODELS) {
        const [day, month] = await Promise.all([
          supabase.from('ai_usage').select('*', { count: 'exact', head: true })
            .eq('user_id', user.id).eq('model', model)
            .gte('created_at', pacificDayStart().toISOString()),
          supabase.from('ai_usage').select('*', { count: 'exact', head: true })
            .eq('user_id', user.id).eq('model', model)
            .gte('created_at', pacificMonthStart().toISOString()),
        ]);
        if (day.error || month.error) missing = true;
        counts[model] = { today: day.count ?? 0, month: month.count ?? 0 };
      }
      setUsageMissing(missing);
      setUsage(counts);
    })();
    checkPing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkPing = async () => {
    setPing('checking');
    try {
      const res = await fetch('/api/ping', { cache: 'no-store' });
      const json = await res.json().catch(() => null);
      setPing(res.ok && json?.status === 'healthy' ? 'healthy' : 'down');
      setPingAt(new Date().toLocaleTimeString());
    } catch {
      setPing('down');
      setPingAt(new Date().toLocaleTimeString());
    }
  };

  const saveVenmo = async () => {
    const clean = normalizeVenmoUsername(venmo);
    if (venmo.trim() && !clean) {
      setVenmoSaved('That does not look like a Venmo username.');
      return;
    }
    setVenmoBusy(true);
    setVenmoSaved(null);
    // Auth metadata always works; also stamp my folder member rows so
    // other members' Pay buttons can find me. Column may not exist
    // yet pre-migration, that part is best-effort.
    const { error } = await supabase.auth.updateUser({
      data: { venmo_username: clean || null },
    });
    if (userId) {
      await supabase
        .from('collection_members')
        .update({ venmo_username: clean || null })
        .eq('user_id', userId);
    }
    setVenmoBusy(false);
    setVenmo(clean);
    setVenmoSaved(error ? error.message : clean ? `Saved @${clean}` : 'Cleared.');
  };

  const saveName = async () => {
    if (!authUser) return;
    setNameBusy(true);
    setNameSaved(null);
    const res = await saveDisplayName(supabase, authUser, displayName);
    setNameBusy(false);
    if (res.error) setNameSaved(res.error);
    else {
      setDisplayName(res.name);
      setNameSaved(`Saved. You show as ${res.name} in folders and splits.`);
    }
  };

  const handleSignOut = async () => {
    // Sign out of this account only; if another is saved, switch to it.
    if (userId) {
      const dest = await signOutAccount(supabase, userId);
      if (dest !== 'login') return;
    } else {
      await signOutAllAccounts(supabase);
    }
    router.push('/login');
    router.refresh();
  };

  const download = (content: string, type: string, name: string) => {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', name);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const today = new Date().toISOString().slice(0, 10);

  const exportCsv = () => {
    const headers = ['Date', 'Vendor', 'Category', 'Total Amount', 'Tax Amount', 'Tip Amount', 'Tags', 'Notes'];
    const rows = receipts.map((r) => [
      `"${r.transaction_date || ''}"`,
      `"${(r.vendor_name || '').replace(/"/g, '""')}"`,
      `"${(r.category || '').replace(/"/g, '""')}"`,
      Number(r.total_amount || 0).toFixed(2),
      Number(r.tax_amount || 0).toFixed(2),
      displayTip(r).amount.toFixed(2),
      `"${getReceiptTags(r).join(', ').replace(/"/g, '""')}"`,
      `"${(r.notes || '').replace(/"/g, '""')}"`,
    ]);
    download(
      [headers.join(','), ...rows.map((row) => row.join(','))].join('\n'),
      'text/csv;charset=utf-8;',
      `receipts_backup_${today}.csv`
    );
  };

  const exportJson = () => {
    download(
      JSON.stringify({ exported_at: new Date().toISOString(), receipts }, null, 2),
      'application/json',
      `receipts_backup_${today}.json`
    );
  };

  const total = receipts.reduce((sum, r) => sum + Number(r.total_amount || 0), 0);
  const undecoded = receipts.filter((r) => receiptNeedsDecode(r));
  const decode = useBatchDecode(supabase, async () => {
    const { data } = await supabase
      .from('receipts')
      .select('*')
      .order('transaction_date', { ascending: false });
    if (data) setReceipts(data as Receipt[]);
  });
  const runDecode = (force: boolean) => {
    const queue = force ? receipts : undecoded;
    if (!confirmDecode(queue.length, force)) return;
    decode.start(queue, { force });
  };

  const card = 'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm';
  const rowBtn =
    'flex w-full items-center gap-3 rounded-xl px-3 py-3 min-h-11 text-left text-sm font-medium text-slate-700 transition hover:bg-slate-50 active:bg-slate-100 disabled:opacity-50';

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-6 sm:px-6">
      <h1 className="text-2xl font-bold text-slate-900">Settings</h1>

      <section className={`${card} mt-5`}>
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-50 text-emerald-700">
            <User className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-slate-900">{displayName || email || 'Signed in'}</p>
            <p className="truncate text-xs text-slate-400">{email}</p>
            <p className="text-xs text-slate-500">
              {loading ? 'Loading receipts…' : `${receipts.length} receipts · ${fmt(total)} tracked`}
            </p>
          </div>
        </div>
        <button onClick={handleSignOut} className={`${rowBtn} mt-3 text-rose-600 hover:bg-rose-50`}>
          <LogOut className="h-4 w-4" /> Sign out of this account
          {savedAccounts.length > 1 ? ' (switches to the other)' : ''}
        </button>
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <ArrowLeftRight className="h-4 w-4 text-emerald-700" /> Accounts on this device
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Save your Personal and Business accounts here and switch from the header pill, no
          password each time. Add the other account once below (Face ID works if that account
          has a passkey registered while it was active). Labels are editable.
        </p>
        <div className="mt-3 space-y-2">
          {savedAccounts.map((account) => {
            const isActive = account.userId === userId;
            const isBusiness = account.label.toLowerCase().includes('business');
            return (
              <div
                key={account.userId}
                className={`rounded-xl border px-3 py-2.5 ${
                  isActive ? 'border-emerald-200 bg-emerald-50/60' : 'border-slate-200 bg-slate-50'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span
                    className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full ${
                      isBusiness ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {isBusiness ? <Briefcase className="h-4 w-4" /> : <User className="h-4 w-4" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 truncate text-sm font-semibold text-slate-900">
                      {account.label}
                      {isActive && (
                        <span className="flex-shrink-0 rounded-full bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                          ACTIVE
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-xs text-slate-400">{account.email}</span>
                  </span>
                  {!isActive && (
                    <button
                      onClick={() => switchAccount(account)}
                      disabled={accountBusy !== null}
                      className="flex-shrink-0 rounded-xl bg-emerald-700 px-3 py-2 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-40"
                    >
                      {accountBusy === account.userId ? 'Switching…' : 'Switch'}
                    </button>
                  )}
                  {isActive && <Check className="h-4 w-4 flex-shrink-0 text-emerald-600" />}
                </div>
                <div className="mt-2 flex gap-2">
                  <input
                    type="text"
                    value={labelDrafts[account.userId] ?? account.label}
                    onChange={(e) =>
                      setLabelDrafts((d) => ({ ...d, [account.userId]: e.target.value }))
                    }
                    onBlur={() => {
                      const draft = (labelDrafts[account.userId] || '').trim();
                      if (draft && draft !== account.label) setAccountLabel(account.userId, draft);
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                    placeholder="Personal / Business"
                    aria-label={`Label for ${account.email}`}
                    className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
                  />
                  <button
                    onClick={() => signOutOne(account)}
                    disabled={accountBusy !== null}
                    className="flex-shrink-0 rounded-xl px-3 py-2 text-sm font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-40"
                  >
                    Sign out
                  </button>
                </div>
              </div>
            );
          })}
          {savedAccounts.length === 0 && (
            <p className="text-xs text-slate-500">No saved accounts yet.</p>
          )}
        </div>
        <button onClick={addAccount} disabled={accountBusy !== null} className={`${rowBtn} mt-2`}>
          <Plus className="h-4 w-4 text-emerald-700" /> Add another account
        </button>
        {savedAccounts.length > 1 && (
          <button
            onClick={signOutAll}
            disabled={accountBusy !== null}
            className={`${rowBtn} text-rose-600 hover:bg-rose-50`}
          >
            <LogOut className="h-4 w-4" /> Sign out of all accounts
          </button>
        )}
        {accountMsg && <p className="mt-2 text-xs leading-relaxed text-rose-600">{accountMsg}</p>}
        <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
          Saved sign-ins live in this browser&apos;s local storage, the same JS-readable storage
          the active session already uses here. Only save accounts on your own device, and sign
          out of all accounts on a shared one. Switching reloads the app so the other
          account&apos;s data is fully cleared from memory.
        </p>
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <User className="h-4 w-4 text-emerald-700" /> Display name
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Shown instead of your email in folder members, paid-by, splits and balances.
        </p>
        <div className="mt-3 flex gap-2">
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && saveName()}
            placeholder="Jonathan"
            autoComplete="name"
            className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-base focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
          />
          <button
            onClick={saveName}
            disabled={nameBusy || !displayName.trim()}
            className="flex-shrink-0 rounded-xl bg-emerald-700 px-4 py-2.5 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-40"
          >
            {nameBusy ? 'Saving…' : 'Save'}
          </button>
        </div>
        {nameSaved && <p className="mt-2 text-xs text-slate-500">{nameSaved}</p>}
      </section>


      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <ScanFace className="h-4 w-4 text-emerald-700" /> Face ID / passkey sign-in
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Register once here while signed in, then the login page gets a Sign in with Face ID
          button. No email or password to type, Face ID (or Touch ID / fingerprint) picks your
          account. Passkeys sync through iCloud Keychain, so your other Apple devices get it too.
          Password and email link sign-in keep working as fallback.
        </p>
        {passkeys === null ? (
          <p className="mt-2 text-xs text-slate-400">Checking passkeys…</p>
        ) : passkeys.length === 0 ? (
          <p className="mt-2 text-xs text-slate-500">No passkey on this account yet.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {passkeys.map((k: any) => (
              <li key={k.id} className="flex items-center gap-2 rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-700">
                <ScanFace className="h-4 w-4 flex-shrink-0 text-emerald-700" />
                <span className="min-w-0 flex-1 truncate">
                  {k.friendly_name || 'Passkey'}
                  <span className="block text-[11px] text-slate-400">
                    Added {new Date(k.created_at).toLocaleDateString()}
                    {k.last_used_at ? ` · last used ${new Date(k.last_used_at).toLocaleDateString()}` : ''}
                  </span>
                </span>
                <button
                  onClick={() => removePasskey(k.id)}
                  disabled={passkeyBusy}
                  aria-label="Delete passkey"
                  className="flex-shrink-0 rounded-lg p-2 text-rose-600 hover:bg-rose-50 disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <button onClick={addPasskey} disabled={passkeyBusy} className={`${rowBtn} mt-2`}>
          {passkeyBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanFace className="h-4 w-4 text-emerald-700" />}
          {passkeys && passkeys.length > 0 ? 'Add Face ID on this device' : 'Set up Face ID sign-in'}
        </button>
        {passkeyMsg && <p className="mt-2 text-xs leading-relaxed text-slate-600">{passkeyMsg}</p>}
        <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
          iPhone note: set it up from the installed app or Safari on this same domain. If the
          Face ID prompt never appears in the installed app, open the site in Safari, register
          there, and it will sync via iCloud Keychain.
        </p>
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Wallet className="h-4 w-4 text-[#008cff]" /> Venmo
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Your username, saved once. Shared-folder balances then get Charge/Pay on Venmo buttons with
          the amount and note prefilled. You still confirm in Venmo, nothing is charged automatically.
          Add other people&apos;s usernames in each folder&apos;s member list.
        </p>
        <div className="mt-3 flex gap-2">
          <input
            type="text"
            value={venmo}
            onChange={(e) => setVenmo(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && saveVenmo()}
            placeholder="@username"
            autoCapitalize="none"
            autoCorrect="off"
            className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-base focus:outline-none focus:ring-2 focus:ring-[#008cff]/30"
          />
          <button
            onClick={saveVenmo}
            disabled={venmoBusy}
            className="flex-shrink-0 rounded-xl bg-[#008cff] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#0074d4] disabled:opacity-40"
          >
            {venmoBusy ? 'Saving…' : 'Save'}
          </button>
        </div>
        {venmoSaved && <p className="mt-2 text-xs text-slate-500">{venmoSaved}</p>}
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <ReceiptText className="h-4 w-4 text-emerald-700" /> Your data
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          Export a copy now and then. The free database can pause after inactivity, so a local backup is your safety net.
        </p>
        <button onClick={exportCsv} disabled={loading || receipts.length === 0} className={rowBtn}>
          <Download className="h-4 w-4" /> Export all receipts (CSV)
        </button>
        <button onClick={exportJson} disabled={loading || receipts.length === 0} className={rowBtn}>
          <DatabaseBackup className="h-4 w-4" /> Full backup (JSON)
        </button>
        <Link href="/" className={rowBtn}>
          <RefreshCw className="h-4 w-4" /> Reprocess tools (on Home)
        </Link>
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Sparkles className="h-4 w-4 text-purple-600" /> Decode register codes
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Turn cryptic register text (e.g. &quot;KS ORG EVOO 2L&quot;) into plain English
          (&quot;Kirkland Signature Organic Extra Virgin Olive Oil 2 Liters&quot;) for all past
          receipts at once. Runs on the server, safe to lock your phone. Original codes are kept
          (raw view on each receipt). One AI request per receipt; it stops before the free quota
          would charge you and resumes where it left off.
        </p>
        <p className="mt-2 text-xs text-slate-500">
          {loading
            ? 'Loading receipts…'
            : `${receipts.length} receipts · ${undecoded.length} not decoded yet`}
        </p>
        {decode.isDecoding && decode.progress ? (
          <div className="mt-3">
            <p className="text-xs font-medium text-purple-800">
              Decoding on server {decode.progress.done} of {decode.progress.total}
              {decode.progress.done < decode.progress.total
                ? ` — working on ${decode.progress.current}…`
                : '…'}
            </p>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-purple-100">
              <div
                className="h-full rounded-full bg-purple-600 transition-all duration-300"
                style={{
                  width: `${Math.round((decode.progress.done / Math.max(decode.progress.total, 1)) * 100)}%`,
                }}
              />
            </div>
            <button onClick={decode.stopWatching} className={`${rowBtn} mt-2`}>
              <Loader2 className="h-4 w-4 animate-spin" /> Stop watching (keeps decoding)
            </button>
          </div>
        ) : (
          <div className="mt-2 flex flex-col gap-1">
            <button
              onClick={() => runDecode(false)}
              disabled={loading || undecoded.length === 0}
              className={rowBtn}
            >
              <Sparkles className="h-4 w-4 text-purple-600" />
              Decode all receipts{undecoded.length > 0 ? ` (${undecoded.length} not decoded)` : ' — all decoded'}
            </button>
            <button
              onClick={() => runDecode(true)}
              disabled={loading || receipts.length === 0}
              className={rowBtn}
            >
              <RefreshCw className="h-4 w-4" /> Re-decode all {receipts.length} receipts
            </button>
          </div>
        )}
        {decode.message && <p className="mt-2 text-xs text-slate-600">{decode.message}</p>}
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Sparkles className="h-4 w-4 text-emerald-700" /> Scanning
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          New scans capture tip automatically, including handwritten tips. The app stops using a model at
          95% of its free daily limit and falls back to the next one, so you shouldn&apos;t get charged.
          Counts below are this app&apos;s own requests, estimates only. Google AI Studio is authoritative,
          limits are per Google project, and they reset at midnight Pacific.
        </p>
        {usageMissing && (
          <p className="mt-2 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Usage tracking table not set up yet. Run section 10 of schema.sql in the Supabase SQL editor to
            turn counts and the quota stop on.
          </p>
        )}
        <div className="mt-3 space-y-3">
          {QUOTA_MODELS.map((model) => {
            const limit = freeDailyLimit(model);
            const todayCount = usage?.[model]?.today ?? 0;
            const monthCount = usage?.[model]?.month ?? 0;
            const left = Math.max(0, limit - todayCount);
            const pct = Math.min(100, Math.round((todayCount / limit) * 100));
            const near = pct >= 80;
            return (
              <div key={model}>
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="font-mono text-slate-700">{model}</span>
                  <span className={near ? 'font-semibold text-amber-700' : 'text-slate-500'}>
                    {usage ? `${left.toLocaleString()} of ${limit.toLocaleString()} left today` : '…'}
                  </span>
                </div>
                <div className="mt-1 h-2 overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full rounded-full ${near ? 'bg-amber-500' : 'bg-emerald-600'}`}
                    style={{ width: `${Math.max(pct, todayCount > 0 ? 2 : 0)}%` }}
                  />
                </div>
                <p className="mt-1 text-[11px] text-slate-400">
                  {todayCount.toLocaleString()} used today · {monthCount.toLocaleString()} this month
                  {near ? ' · near the free limit, fallback will kick in' : ''}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <HeartPulse className="h-4 w-4 text-emerald-700" /> Backend keep-alive
        </h2>
        <div className="mt-2 flex items-center gap-2 text-sm">
          {ping === 'checking' && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
          {ping === 'healthy' && <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
          {ping === 'down' && <AlertTriangle className="h-4 w-4 text-rose-600" />}
          <span className="text-slate-700">
            {ping === 'checking' && 'Checking database…'}
            {ping === 'healthy' && 'Database awake and healthy'}
            {ping === 'down' && 'Database unreachable, it may be paused'}
          </span>
          {pingAt && <span className="text-xs text-slate-400">at {pingAt}</span>}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          A daily ping to <span className="font-mono">/api/ping</span> keeps the free Supabase project from
          pausing. Set that up on cron-job.org if you haven&apos;t yet.
        </p>
        <button onClick={checkPing} className={rowBtn}>
          <RefreshCw className="h-4 w-4" /> Check again
        </button>
      </section>

      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Palette className="h-4 w-4 text-emerald-700" /> Theme
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Receipt-paper look: warm cream, deep green ink, monospace numbers. One theme for now, no dark mode yet.
        </p>
      </section>
      <section className={`${card} mt-4`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Mail className="h-4 w-4 text-emerald-700" /> Email receipt import
        </h2>
        <div className="mt-1 space-y-2 text-xs leading-relaxed text-slate-500">
          <p>
            On the Snap tab, upload a saved email (.eml or .msg, PDF/image attachments are read
            too) or paste the email text. You review everything before saving, duplicates are
            flagged, and it lands in whichever account is active, so switch to Business first
            for business receipts.
          </p>
          <p>
            <span className="font-semibold text-slate-700">Gmail:</span> open the receipt email,
            three dots, Download message, then upload that .eml. A filter (Settings, Filters,
            from your receipt senders, apply label Receipts) keeps them in one place to grab.
          </p>
          <p>
            <span className="font-semibold text-slate-700">Apple Mail:</span> drag the email into
            Files, or select all and copy, then paste on the Snap tab.
          </p>
          <p>
            No forwarding address yet: that needs an inbound-email service (another account to
            secure, free tiers cap volume), and Gmail auto-import needs Google OAuth approval.
            If email volume ever justifies it, a signed webhook into this same importer is the
            upgrade path.
          </p>
        </div>
        <Link href="/upload" className={rowBtn}>
          <Mail className="h-4 w-4" /> Import an email receipt
        </Link>
      </section>

    </main>
  );
}
