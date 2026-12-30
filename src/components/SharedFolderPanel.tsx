'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { Receipt } from '@/lib/types';
import type { Collection } from '@/lib/collections';
import {
  fetchMembers,
  fetchSplits,
  fetchSettlements,
  inviteMember,
  addGuest,
  removeMember,
  setMemberRole,
  addSettlement,
  computeBalances,
  folderReceipts,
  memberLabel,
  memberVenmo,
  setMemberVenmo,
  type CollectionMember,
  type ReceiptSplit,
  type Settlement,
} from '@/lib/sharing';
import { nameFromEmail } from '@/lib/profile';
import { venmoLink } from '@/lib/venmo';
import VenmoQrModal from '@/components/VenmoQrModal';
import { X, Users, UserPlus, Loader2, Trash2, ArrowRight, Check, Wallet, QrCode } from 'lucide-react';

interface Props {
  collection: Collection;
  receipts: Receipt[];
  onClose: () => void;
}

/** Members, invites, guests, balances and settle-up for a folder. */
export default function SharedFolderPanel({ collection, receipts, onClose }: Props) {
  const supabase = createClient();
  const [members, setMembers] = useState<CollectionMember[]>([]);
  const [splits, setSplits] = useState<ReceiptSplit[]>([]);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'editor' | 'viewer'>('editor');
  const [claimGuestId, setClaimGuestId] = useState<string>('');
  const [guestName, setGuestName] = useState('');
  const [busy, setBusy] = useState(false);
  const [settleFrom, setSettleFrom] = useState('');
  const [settleTo, setSettleTo] = useState('');
  const [settleAmount, setSettleAmount] = useState('');
  const [me, setMe] = useState<{ id: string; email: string; venmo: string } | null>(null);
  const [venmoDrafts, setVenmoDrafts] = useState<Record<string, string>>({});
  const [inviteVenmo, setInviteVenmo] = useState('');
  const [guestVenmo, setGuestVenmo] = useState('');
  const [qrDebt, setQrDebt] = useState<{ href: string; title: string; subtitle: string } | null>(null);

  const reload = async () => {
    const [m, sp, st] = await Promise.all([
      fetchMembers(supabase, collection.id),
      fetchSplits(supabase, collection.id),
      fetchSettlements(supabase, collection.id),
    ]);
    setMembers(m);
    setSplits(sp);
    setSettlements(st);
    setLoading(false);
  };

  useEffect(() => {
    reload();
    supabase.auth.getUser().then(({ data }: any) => {
      const user = data?.user;
      if (user) {
        setMe({
          id: user.id,
          email: (user.email || '').toLowerCase(),
          venmo: user.user_metadata?.venmo_username || '',
        });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collection.id]);

  const { balances, debts } = useMemo(
    () => computeBalances(members, folderReceipts(receipts, collection.id), splits, settlements),
    [members, receipts, collection.id, splits, settlements]
  );
  const guests = members.filter((m) => m.is_guest);
  const isMe = (m: CollectionMember) =>
    !!me && (m.user_id === me.id || (!!m.email && m.email.toLowerCase() === me.email));
  // My own username may live in Settings (auth metadata) before it
  // lands on my member row.
  const venmoOf = (m: CollectionMember) => memberVenmo(m) || (isMe(m) ? me?.venmo || '' : '');


  const run = async (fn: () => Promise<{ error?: string }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const { error: err } = await fn();
    setBusy(false);
    if (err) {
      setError(err);
      return;
    }
    await reload();
  };

  const handleVenmoSave = (m: CollectionMember) => {
    const draft = venmoDrafts[m.id];
    if (draft === undefined || draft.trim() === venmoOf(m)) return;
    run(async () => {
      const { error: err } = await setMemberVenmo(supabase, m.id, draft);
      if (!err) {
        setVenmoDrafts((d) => {
          const next = { ...d };
          delete next[m.id];
          return next;
        });
      }
      return { error: err };
    });
  };

  const handleInvite = () =>
    run(async () => {
      const { member, error: err } = await inviteMember(
        supabase,
        collection.id,
        inviteEmail,
        inviteRole,
        claimGuestId || null
      );
      if (!err) {
        if (member?.id && inviteVenmo.trim()) {
          await setMemberVenmo(supabase, member.id, inviteVenmo);
        }
        setInviteEmail('');
        setInviteVenmo('');
        setClaimGuestId('');
      }
      return { error: err };
    });

  const handleGuest = () =>
    run(async () => {
      const { member, error: err } = await addGuest(supabase, collection.id, guestName);
      if (!err) {
        if (member?.id && guestVenmo.trim()) {
          await setMemberVenmo(supabase, member.id, guestVenmo);
        }
        setGuestName('');
        setGuestVenmo('');
      }
      return { error: err };
    });

  const handleSettle = (fromId?: string, toId?: string, amount?: number) =>
    run(async () => {
      const from = members.find((m) => m.id === (fromId || settleFrom));
      const to = members.find((m) => m.id === (toId || settleTo));
      const amt = amount ?? parseFloat(settleAmount);
      if (!from || !to || from.id === to.id) return { error: 'Pick two different people.' };
      if (!amt || amt <= 0) return { error: 'Enter an amount.' };
      const { error: err } = await addSettlement(supabase, collection.id, from, to, amt);
      if (!err) setSettleAmount('');
      return { error: err?.message };
    });

  const inputCls =
    'px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-slate-900/50 backdrop-blur-sm">
      <div className="bg-white rounded-t-3xl sm:rounded-2xl shadow-xl max-w-lg w-full h-[92dvh] sm:h-auto sm:max-h-[90vh] flex flex-col overflow-hidden border border-slate-200">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
          <div>
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <Users className="w-5 h-5 text-emerald-600" /> {collection.name}
            </h2>
            <p className="text-xs text-slate-500">Shared folder · members, balances, settle up</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-xl hover:bg-slate-100 text-slate-500">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="overflow-y-auto p-5 space-y-6">
          {error && (
            <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
              {error}
            </p>
          )}
          {loading ? (
            <p className="text-sm text-slate-400 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading members…
            </p>
          ) : (
            <>
              {/* Balances */}
              <section>
                <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
                  Balances
                </h3>
                {members.length <= 1 ? (
                  <p className="text-xs text-slate-500">
                    Invite people or add guests below, then splits and balances show up here.
                    Receipts with no custom split divide equally.
                  </p>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      {balances.map((b) => (
                        <div
                          key={b.member.id}
                          className="flex items-center justify-between text-sm bg-slate-50 border border-slate-100 rounded-xl px-3 py-2"
                        >
                          <span className="font-medium truncate">
                            {memberLabel(b.member)}
                            {b.coveredByNames.length > 0 && (
                              <span className="ml-1.5 text-[10px] font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-full px-1.5 py-0.5">
                                covered by {b.coveredByNames.join(', ')}
                              </span>
                            )}
                            {b.member.is_guest && (
                              <span className="ml-1.5 text-[10px] font-semibold text-slate-500 bg-slate-200 rounded-full px-1.5 py-0.5">
                                guest
                              </span>
                            )}
                          </span>
                          <span
                            className={`font-mono tabular-nums text-xs font-bold ${
                              b.net > 0.004
                                ? 'text-emerald-700'
                                : b.net < -0.004
                                  ? 'text-rose-700'
                                  : 'text-slate-400'
                            }`}
                          >
                            {b.net > 0.004
                              ? `gets back $${b.net.toFixed(2)}`
                              : b.net < -0.004
                                ? `owes $${Math.abs(b.net).toFixed(2)}`
                                : 'settled'}
                          </span>
                        </div>
                      ))}
                    </div>
                    {debts.length > 0 && (
                      <div className="mt-3 space-y-1.5">
                        <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                          Who owes whom
                        </p>
                        {debts.map((d, idx) => {
                          // Venmo charge goes to whoever confirms it, so
                          // only offer it when I'm one side of the debt:
                          // owed to me -> charge them, I owe -> pay them.
                          const venmo =
                            isMe(d.to) && venmoOf(d.from)
                              ? {
                                  label: 'Charge on Venmo',
                                  href: venmoLink({
                                    txn: 'charge',
                                    username: venmoOf(d.from),
                                    amount: d.amount,
                                    note: `${collection.name} settle up`,
                                  }),
                                }
                              : isMe(d.from) && venmoOf(d.to)
                                ? {
                                    label: 'Pay on Venmo',
                                    href: venmoLink({
                                      txn: 'pay',
                                      username: venmoOf(d.to),
                                      amount: d.amount,
                                      note: `${collection.name} settle up`,
                                    }),
                                  }
                                : null;
                          const missingVenmoFor = isMe(d.to)
                            ? !venmoOf(d.from) && memberLabel(d.from)
                            : isMe(d.from)
                              ? !venmoOf(d.to) && memberLabel(d.to)
                              : null;
                          return (
                            <div
                              key={idx}
                              className="flex flex-wrap items-center gap-2 text-sm bg-emerald-50 border border-emerald-100 rounded-xl px-3 py-2"
                            >
                              <span className="font-medium truncate">{memberLabel(d.from)}</span>
                              <ArrowRight className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                              <span className="font-medium truncate">{memberLabel(d.to)}</span>
                              <span className="ml-auto font-mono tabular-nums font-bold">
                                ${d.amount.toFixed(2)}
                              </span>
                              {venmo?.href && (
                                <a
                                  href={venmo.href}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#008cff] hover:bg-[#0074d4] text-white text-[11px] font-bold rounded-lg flex-shrink-0"
                                >
                                  <Wallet className="w-3 h-3" /> {venmo.label}
                                </a>
                              )}
                              {venmoOf(d.to) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const href = venmoLink({
                                      txn: 'pay',
                                      username: venmoOf(d.to),
                                      amount: d.amount,
                                      note: `${collection.name} settle up`,
                                    });
                                    if (href)
                                      setQrDebt({
                                        href,
                                        title: `Pay ${memberLabel(d.to)} $${d.amount.toFixed(2)}`,
                                        subtitle: `${memberLabel(d.from)} → ${memberLabel(d.to)} · ${collection.name} · @${venmoOf(d.to)}`,
                                      });
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-[#008cff]/40 text-[#0074d4] text-[11px] font-bold rounded-lg flex-shrink-0"
                                >
                                  <QrCode className="w-3 h-3" /> QR
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleSettle(d.from.id, d.to.id, d.amount)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-[11px] font-bold rounded-lg flex-shrink-0"
                              >
                                <Check className="w-3 h-3" /> Settle
                              </button>
                              {missingVenmoFor && (
                                <p className="w-full text-[11px] text-slate-500">
                                  Add {missingVenmoFor}&apos;s Venmo username below to charge/pay
                                  with one tap. Amount and note prefill, you confirm in Venmo, then
                                  tap Settle here.
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </section>

              {/* Members */}
              <section>
                <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
                  Members ({members.length})
                </h3>
                <div className="space-y-1.5">
                  {members.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-center gap-2 text-sm bg-white border border-slate-200 rounded-xl px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium truncate">
                          {memberLabel(m)}
                          {m.is_guest && (
                            <span className="ml-1.5 text-[10px] font-semibold text-slate-500 bg-slate-200 rounded-full px-1.5 py-0.5">
                              guest
                            </span>
                          )}
                          {m.status === 'pending' && (
                            <span className="ml-1.5 text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-1.5 py-0.5">
                              pending invite
                            </span>
                          )}
                        </p>
                        {m.display_name && m.email && (
                          <p className="text-[11px] text-slate-400 truncate">{m.email}</p>
                        )}
                        <div className="mt-1 flex items-center gap-1">
                          <span className="text-[11px] font-semibold text-[#008cff]">Venmo</span>
                          <input
                            type="text"
                            value={venmoDrafts[m.id] ?? venmoOf(m)}
                            onChange={(e) =>
                              setVenmoDrafts((d) => ({ ...d, [m.id]: e.target.value }))
                            }
                            onBlur={() => handleVenmoSave(m)}
                            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                            placeholder="@username"
                            autoCapitalize="none"
                            autoCorrect="off"
                            className="w-32 min-w-0 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-[#008cff]/30"
                          />
                          {venmoOf(m) && (
                            <span className="text-[11px] text-slate-400">@{venmoOf(m)}</span>
                          )}
                        </div>
                      </div>
                      {m.role === 'owner' ? (
                        <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5">
                          owner
                        </span>
                      ) : (
                        <>
                          <select
                            value={m.role}
                            disabled={busy || m.is_guest}
                            onChange={(e) =>
                              run(async () => {
                                const { error: err } = await setMemberRole(
                                  supabase,
                                  m.id,
                                  e.target.value as 'editor' | 'viewer'
                                );
                                return { error: err?.message };
                              })
                            }
                            className="text-xs bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5"
                          >
                            <option value="editor">editor</option>
                            <option value="viewer">viewer</option>
                          </select>
                          <button
                            type="button"
                            title="Remove"
                            disabled={busy}
                            onClick={() => {
                              if (!confirm(`Remove ${memberLabel(m)} from this folder?`)) return;
                              run(async () => {
                                const { error: err } = await removeMember(supabase, m.id);
                                return { error: err?.message };
                              });
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              {/* Invite */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                  <UserPlus className="w-3.5 h-3.5" /> Invite by email
                </h3>
                <div className="flex gap-2">
                  <input
                    type="email"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="friend@email.com"
                    className={`${inputCls} flex-1 min-w-0`}
                  />
                  <select
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as 'editor' | 'viewer')}
                    className={`${inputCls} flex-shrink-0`}
                  >
                    <option value="editor">editor</option>
                    <option value="viewer">viewer</option>
                  </select>
                  <button
                    type="button"
                    disabled={busy || !inviteEmail.trim()}
                    onClick={handleInvite}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl flex-shrink-0"
                  >
                    Invite
                  </button>
                </div>
                {guests.length > 0 && (
                  <select
                    value={claimGuestId}
                    onChange={(e) => setClaimGuestId(e.target.value)}
                    className={`${inputCls} w-full`}
                  >
                    <option value="">New person (not claiming a guest)</option>
                    {guests.map((g) => (
                      <option key={g.id} value={g.id}>
                        This is guest “{memberLabel(g)}” — merge their history
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  value={inviteVenmo}
                  onChange={(e) => setInviteVenmo(e.target.value)}
                  placeholder="Venmo @username (optional)"
                  autoCapitalize="none"
                  autoCorrect="off"
                  className={`${inputCls} w-full`}
                />
                <p className="text-[11px] text-slate-400">
                  No account yet? Invite stays pending and links when they sign up with that email.
                </p>
              </section>

              {/* Guest */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  Add guest (no account)
                </h3>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={guestName}
                    onChange={(e) => setGuestName(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleGuest()}
                    placeholder="Name, e.g. Jess"
                    className={`${inputCls} flex-1 min-w-0`}
                  />
                  <button
                    type="button"
                    disabled={busy || !guestName.trim()}
                    onClick={handleGuest}
                    className="px-4 py-2 bg-white border border-emerald-300 text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 text-xs font-bold rounded-xl flex-shrink-0"
                  >
                    Add guest
                  </button>
                </div>
                <input
                  type="text"
                  value={guestVenmo}
                  onChange={(e) => setGuestVenmo(e.target.value)}
                  placeholder="Venmo @username (optional)"
                  autoCapitalize="none"
                  autoCorrect="off"
                  className={`${inputCls} w-full`}
                />
                <p className="text-[11px] text-slate-400">
                  Guests can owe, pay, and be assigned shares. Invite them by email later to claim
                  the guest and merge history.
                </p>
              </section>

              {/* Manual settle + history */}
              {members.length > 1 && (
                <section className="space-y-2">
                  <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Record a payment
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    <select
                      value={settleFrom}
                      onChange={(e) => setSettleFrom(e.target.value)}
                      className={`${inputCls} flex-1 min-w-28`}
                    >
                      <option value="">From…</option>
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {memberLabel(m)}
                        </option>
                      ))}
                    </select>
                    <select
                      value={settleTo}
                      onChange={(e) => setSettleTo(e.target.value)}
                      className={`${inputCls} flex-1 min-w-28`}
                    >
                      <option value="">To…</option>
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {memberLabel(m)}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      value={settleAmount}
                      onChange={(e) => setSettleAmount(e.target.value)}
                      placeholder="$"
                      className={`${inputCls} w-24`}
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleSettle()}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl"
                    >
                      Record
                    </button>
                  </div>
                  {settlements.length > 0 && (
                    <div className="space-y-1 pt-1">
                      {settlements.map((s) => {
                        const from = members.find((m) => m.id === s.from_member_id);
                        const to = members.find((m) => m.id === s.to_member_id);
                        return (
                          <p key={s.id} className="text-xs text-slate-500">
                            {from ? memberLabel(from) : nameFromEmail(s.from_email)} paid{' '}
                            {to ? memberLabel(to) : nameFromEmail(s.to_email)}{' '}
                            <span className="font-mono tabular-nums font-semibold text-slate-700">
                              ${Number(s.amount).toFixed(2)}
                            </span>{' '}
                            · {s.created_at.slice(0, 10)}
                            {s.note ? ` · ${s.note}` : ''}
                          </p>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </div>
      {qrDebt && (
        <VenmoQrModal
          href={qrDebt.href}
          title={qrDebt.title}
          subtitle={qrDebt.subtitle}
          onClose={() => setQrDebt(null)}
        />
      )}
    </div>
  );
}
