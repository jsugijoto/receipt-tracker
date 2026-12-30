'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { Receipt, ReceiptItem } from '@/lib/types';
import { updateReceipt } from '@/lib/receipts';
import { getTipAmount } from '@/lib/tip';
import {
  ensureSingleReceiptCollection,
  fetchCollection,
  getReceiptCollectionId,
  isSingleSplitCollection,
  type Collection,
} from '@/lib/collections';
import {
  fetchMembers,
  fetchSettlements,
  inviteMember,
  addGuest,
  removeMember,
  addSettlement,
  saveSplits,
  computeBalances,
  memberLabel,
  memberVenmo,
  setMemberVenmo,
  type CollectionMember,
  type ReceiptSplit,
  type Settlement,
} from '@/lib/sharing';
import { nameFromEmail } from '@/lib/profile';
import { applyCovered, computeItemShares, parseCoveredBy, type CoveredBy, type ItemAssignments } from '@/lib/itemSplit';
import { venmoLink } from '@/lib/venmo';
import ItemAssignment from '@/components/ItemAssignment';
import VenmoQrModal from '@/components/VenmoQrModal';
import {
  Users,
  UserPlus,
  Loader2,
  Trash2,
  ArrowRight,
  Check,
  Wallet,
  QrCode,
  Split,
} from 'lucide-react';

interface Props {
  receipt: Receipt;
  items: ReceiptItem[];
  /** Receipt changed (split group created, paid_by/splits saved). */
  onReceiptChange?: (updated: Receipt) => void;
}

/**
 * Split one receipt without a folder. Behind the scenes it reuses
 * the folder machinery via a hidden single-receipt collection
 * (schema.sql section 13), so participants/guests, item assignment,
 * balances, settle-up and Venmo charge/pay/QR all work the same.
 * If the receipt is already in a folder, that folder's members are
 * the participants.
 */
export default function ReceiptSplitPanel({ receipt, items, onReceiptChange }: Props) {
  const supabase = createClient();
  const [collection, setCollection] = useState<Collection | null>(null);
  const [isSingle, setIsSingle] = useState(false);
  const [started, setStarted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [members, setMembers] = useState<CollectionMember[]>([]);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [assignments, setAssignments] = useState<ItemAssignments>([]);
  const [paidByMemberId, setPaidByMemberId] = useState<string | null>(null);
  const [coveredBy, setCoveredBy] = useState<CoveredBy>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [guestName, setGuestName] = useState('');
  const [guestVenmo, setGuestVenmo] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteVenmo, setInviteVenmo] = useState('');
  const [claimGuestId, setClaimGuestId] = useState('');
  const [venmoDrafts, setVenmoDrafts] = useState<Record<string, string>>({});
  const [me, setMe] = useState<{ id: string; email: string; venmo: string } | null>(null);
  const [qrDebt, setQrDebt] = useState<{ href: string; title: string; subtitle: string } | null>(
    null
  );

  const total = Number(receipt.total_amount) || 0;
  const tax = Number(receipt.tax_amount) || 0;
  const tip = getTipAmount(receipt);
  const owner = members.find((m) => m.role === 'owner') || members[0];
  const paidByEffective = paidByMemberId || owner?.id || null;
  const guests = members.filter((m) => m.is_guest);
  const isMe = (m: CollectionMember) =>
    !!me && (m.user_id === me.id || (!!m.email && m.email.toLowerCase() === me.email));
  const venmoOf = (m: CollectionMember) => memberVenmo(m) || (isMe(m) ? me?.venmo || '' : '');

  const reloadPeople = async (collectionId: string) => {
    const [m, st] = await Promise.all([
      fetchMembers(supabase, collectionId),
      fetchSettlements(supabase, collectionId),
    ]);
    setMembers(m);
    setSettlements(st);
    return m;
  };

  // Reset per receipt; if it already has a split group (folder or
  // hidden single), load it so balances show right away.
  useEffect(() => {
    setAssignments(
      Array.isArray(receipt.raw_ocr_json?.item_assignments)
        ? receipt.raw_ocr_json.item_assignments
        : []
    );
    setPaidByMemberId(receipt.paid_by_member_id || null);
    setCoveredBy(parseCoveredBy(receipt.raw_ocr_json?.covered_by));
    setDirty(false);
    setError(null);
    setSavedNote(null);
    setCollection(null);
    setMembers([]);
    setSettlements([]);
    const existingId = getReceiptCollectionId(receipt);
    setStarted(!!existingId);
    setIsSingle(receipt.raw_ocr_json?.single_split_collection_id === existingId);
    if (existingId) {
      setLoading(true);
      Promise.all([fetchCollection(supabase, existingId), reloadPeople(existingId)])
        .then(([col]) => {
          if (col) {
            setCollection(col);
            setIsSingle(isSingleSplitCollection(col));
          }
        })
        .finally(() => setLoading(false));
    }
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
  }, [receipt.id]);

  // Per-person shares from item assignment, scaled so they always
  // add up to the receipt total (items+tax+tip can drift a bit).
  const shares = useMemo(() => {
    if (members.length === 0) return [];
    if (items.length === 0) {
      const each = total / members.length;
      return applyCovered(
        members.map((member) => ({
          member,
          subtotal: each,
          tax: 0,
          tip: 0,
          total: Number(each.toFixed(2)),
        })),
        coveredBy
      );
    }
    const { shares: raw } = computeItemShares(items, assignments, members, tax, tip, coveredBy);
    const sum = raw.reduce((s, p) => s + p.total, 0);
    if (sum <= 0 || Math.abs(sum - total) <= 0.02) return raw;
    const factor = total / sum;
    return raw.map((p) => ({ ...p, total: Number((p.total * factor).toFixed(2)) }));
  }, [items, assignments, members, tax, tip, total, coveredBy]);

  const { balances, debts } = useMemo(() => {
    const previewSplits: ReceiptSplit[] = shares.map((sh) => ({
      id: `preview-${sh.member.id}`,
      receipt_id: receipt.id,
      collection_id: collection?.id || null,
      member_id: sh.member.id,
      email: sh.member.email || null,
      share_amount: sh.total,
    }));
    return computeBalances(
      members,
      [{ ...receipt, paid_by_member_id: paidByEffective, raw_ocr_json: { ...(receipt.raw_ocr_json || {}), covered_by: coveredBy } }],
      previewSplits,
      settlements
    );
  }, [members, shares, settlements, receipt, collection?.id, paidByEffective, coveredBy]);

  const run = async (fn: () => Promise<{ error?: string }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const { error: err } = await fn();
    setBusy(false);
    if (err) setError(err);
  };

  const handleStart = () =>
    run(async () => {
      const { collection: col, isSingle: single, error: err } =
        await ensureSingleReceiptCollection(supabase, receipt.id);
      if (err || !col) return { error: err || 'Could not start the split.' };
      setCollection(col);
      setIsSingle(!!single);
      setStarted(true);
      const m = await reloadPeople(col.id);
      const own = m.find((x) => x.role === 'owner') || m[0];
      if (!paidByMemberId && own) setPaidByMemberId(own.id);
      onReceiptChange?.({
        ...receipt,
        collection_id: col.id,
        paid_by_member_id: paidByMemberId || own?.id || null,
        paid_by_email:
          m.find((x) => x.id === (paidByMemberId || own?.id))?.email || receipt.paid_by_email,
        raw_ocr_json: single
          ? { ...(receipt.raw_ocr_json || {}), single_split_collection_id: col.id }
          : receipt.raw_ocr_json,
      });
      return {};
    });

  // Save without the busy wrapper, for settle-after-edit.
  const handleSaveInner = async (): Promise<{ error?: string }> => {
    if (!collection) return { error: 'Start the split first.' };
    const payer = members.find((m) => m.id === paidByEffective);
    const { error: receiptErr } = await updateReceipt(supabase, receipt.id, {
      collection_id: collection.id,
      paid_by_member_id: paidByEffective,
      paid_by_email: payer?.email || null,
      raw_ocr_json: {
        ...(receipt.raw_ocr_json || {}),
        item_assignments: assignments,
        covered_by: coveredBy,
        ...(isSingle ? { single_split_collection_id: collection.id } : {}),
      },
    });
    if (receiptErr) return { error: receiptErr.message };
    const { error: splitErr } = await saveSplits(
      supabase,
      receipt.id,
      collection.id,
      shares.map((sh) => ({ member: sh.member, amount: sh.total }))
    );
    if (splitErr) return { error: splitErr.message };
    setDirty(false);
    onReceiptChange?.({
      ...receipt,
      collection_id: collection.id,
      paid_by_member_id: paidByEffective,
      paid_by_email: payer?.email || null,
      raw_ocr_json: {
        ...(receipt.raw_ocr_json || {}),
        item_assignments: assignments,
        covered_by: coveredBy,
        ...(isSingle ? { single_split_collection_id: collection.id } : {}),
      },
    });
    return {};
  };


  const handleSave = () =>
    run(async () => {
      const result = await handleSaveInner();
      if (!result.error) setSavedNote('Split saved.');
      return result;
    });

  const handleGuest = () =>
    run(async () => {
      if (!collection) return { error: 'Start the split first.' };
      const { member, error: err } = await addGuest(supabase, collection.id, guestName);
      if (!err) {
        if (member?.id && guestVenmo.trim()) {
          await setMemberVenmo(supabase, member.id, guestVenmo);
        }
        setGuestName('');
        setGuestVenmo('');
        setDirty(true);
        await reloadPeople(collection.id);
      }
      return { error: err };
    });

  const handleInvite = () =>
    run(async () => {
      if (!collection) return { error: 'Start the split first.' };
      const { member, error: err } = await inviteMember(
        supabase,
        collection.id,
        inviteEmail,
        'editor',
        claimGuestId || null
      );
      if (!err) {
        if (member?.id && inviteVenmo.trim()) {
          await setMemberVenmo(supabase, member.id, inviteVenmo);
        }
        setInviteEmail('');
        setInviteVenmo('');
        setClaimGuestId('');
        setDirty(true);
        await reloadPeople(collection.id);
      }
      return { error: err };
    });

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
        if (collection) await reloadPeople(collection.id);
      }
      return { error: err };
    });
  };

  const handleSettle = (from: CollectionMember, to: CollectionMember, amount: number) =>
    run(async () => {
      if (!collection) return { error: 'Start the split first.' };
      // Persist the current split first so balances match the payment.
      if (dirty) {
        const saved = await handleSaveInner();
        if (saved.error) return saved;
      }
      const { error: err } = await addSettlement(
        supabase,
        collection.id,
        from,
        to,
        amount,
        `${receipt.vendor_name} split`
      );
      if (!err) await reloadPeople(collection.id);
      return { error: err?.message };
    });

  const inputCls =
    'px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600';

  return (
    <div className="border border-emerald-200 bg-emerald-50/40 rounded-2xl p-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Split className="w-4 h-4 text-emerald-600" /> Split this receipt
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            {!started
              ? 'No folder needed. Add people, assign items, settle on Venmo.'
              : isSingle
                ? 'Just this receipt, not in a folder.'
                : `With folder “${collection?.name || ''}” members.`}
          </p>
        </div>
        {started && members.length >= 2 && (
          <button
            type="button"
            disabled={busy || !dirty}
            onClick={handleSave}
            className="inline-flex items-center gap-1 px-3 py-2 min-h-11 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl flex-shrink-0"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
            {dirty ? 'Save split' : 'Saved'}
          </button>
        )}
      </div>

      {error && (
        <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
          {error}
        </p>
      )}
      {savedNote && !dirty && <p className="text-xs text-emerald-700">{savedNote}</p>}

      {!started ? (
        <button
          type="button"
          disabled={busy}
          onClick={handleStart}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-11 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl"
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Users className="w-3.5 h-3.5" />}
          Split with people
        </button>
      ) : loading ? (
        <p className="text-sm text-slate-400 flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading split…
        </p>
      ) : (
        <>
          {/* Participants */}
          <section className="space-y-2">
            <h4 className="text-[11px] font-bold text-slate-600 uppercase tracking-wider">
              People ({members.length})
            </h4>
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
                      {coveredBy[m.id] && (
                        <span className="ml-1.5 text-[10px] font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-full px-1.5 py-0.5">
                          covered by {memberLabel(members.find((x) => x.id === coveredBy[m.id]) || m)}
                        </span>
                      )}
                      {m.role === 'owner' && (
                        <span className="ml-1.5 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-1.5 py-0.5">
                          paid / owner
                        </span>
                      )}
                    </p>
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
                  {m.role !== 'owner' && (
                    <button
                      type="button"
                      title="Remove from split"
                      disabled={busy}
                      onClick={() => {
                        if (!confirm(`Remove ${memberLabel(m)} from this split?`)) return;
                        run(async () => {
                          const { error: err } = await removeMember(supabase, m.id);
                          if (!err && collection) {
                            setDirty(true);
                            await reloadPeople(collection.id);
                          }
                          return { error: err?.message };
                        });
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>

            {/* Add guest / invite inline */}
            <div className="flex gap-2">
              <input
                type="text"
                value={guestName}
                onChange={(e) => setGuestName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleGuest()}
                placeholder="Add guest by name, e.g. Jess"
                className={`${inputCls} flex-1 min-w-0`}
              />
              <input
                type="text"
                value={guestVenmo}
                onChange={(e) => setGuestVenmo(e.target.value)}
                placeholder="Venmo @ (optional)"
                autoCapitalize="none"
                autoCorrect="off"
                className={`${inputCls} w-36 flex-shrink-0`}
              />
              <button
                type="button"
                disabled={busy || !guestName.trim()}
                onClick={handleGuest}
                className="px-3 py-2 bg-white border border-emerald-300 text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 text-xs font-bold rounded-xl flex-shrink-0"
              >
                Add
              </button>
            </div>
            <div className="flex gap-2">
              <input
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="Or invite by email"
                className={`${inputCls} flex-1 min-w-0`}
              />
              <input
                type="text"
                value={inviteVenmo}
                onChange={(e) => setInviteVenmo(e.target.value)}
                placeholder="Venmo @ (optional)"
                autoCapitalize="none"
                autoCorrect="off"
                className={`${inputCls} w-36 flex-shrink-0`}
              />
              <button
                type="button"
                disabled={busy || !inviteEmail.trim()}
                onClick={handleInvite}
                className="inline-flex items-center gap-1 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl flex-shrink-0"
              >
                <UserPlus className="w-3.5 h-3.5" /> Invite
              </button>
            </div>
            {guests.length > 0 && (
              <select
                value={claimGuestId}
                onChange={(e) => setClaimGuestId(e.target.value)}
                className={`${inputCls} w-full`}
              >
                <option value="">Invite is a new person</option>
                {guests.map((g) => (
                  <option key={g.id} value={g.id}>
                    Invite is guest “{memberLabel(g)}” — merge their history
                  </option>
                ))}
              </select>
            )}
          </section>

          {members.length < 2 ? (
            <p className="text-xs text-slate-500">
              Add at least one more person above, then assign items and settle up here.
            </p>
          ) : (
            <>
              {/* Item assignment + paid by */}
              <ItemAssignment
                items={items}
                assignments={assignments}
                onChange={(next) => {
                  setAssignments(next);
                  setDirty(true);
                  setSavedNote(null);
                }}
                members={members}
                tax={tax}
                tip={tip}
                total={total}
                paidByMemberId={paidByEffective}
                onPaidByChange={(id) => {
                  setPaidByMemberId(id);
                  setDirty(true);
                  setSavedNote(null);
                }}
                coveredBy={coveredBy}
                onCoveredByChange={(next) => {
                  setCoveredBy(next);
                  setDirty(true);
                  setSavedNote(null);
                }}
              />

              {/* Balances for this receipt */}
              <section className="space-y-1.5">
                <h4 className="text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                  Balances on this receipt
                </h4>
                {balances.map((b) => (
                  <div
                    key={b.member.id}
                    className="flex items-center justify-between text-sm bg-white border border-slate-100 rounded-xl px-3 py-2"
                  >
                    <span className="font-medium truncate">
                      {memberLabel(b.member)}
                      {b.coveredByNames.length > 0 && (
                        <span className="ml-1.5 text-[10px] font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-full px-1.5 py-0.5">
                          covered by {b.coveredByNames.join(', ')}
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
                {debts.map((d, idx) => {
                  const note = `${receipt.vendor_name} split`;
                  const venmo =
                    isMe(d.to) && venmoOf(d.from)
                      ? {
                          label: 'Charge on Venmo',
                          href: venmoLink({
                            txn: 'charge',
                            username: venmoOf(d.from),
                            amount: d.amount,
                            note,
                          }),
                        }
                      : isMe(d.from) && venmoOf(d.to)
                        ? {
                            label: 'Pay on Venmo',
                            href: venmoLink({
                              txn: 'pay',
                              username: venmoOf(d.to),
                              amount: d.amount,
                              note,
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
                      className="flex flex-wrap items-center gap-2 text-sm bg-white border border-emerald-100 rounded-xl px-3 py-2"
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
                              note,
                            });
                            if (href)
                              setQrDebt({
                                href,
                                title: `Pay ${memberLabel(d.to)} $${d.amount.toFixed(2)}`,
                                subtitle: `${memberLabel(d.from)} → ${memberLabel(d.to)} · ${receipt.vendor_name} · @${venmoOf(d.to)}`,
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
                        onClick={() => handleSettle(d.from, d.to, d.amount)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-[11px] font-bold rounded-lg flex-shrink-0"
                      >
                        <Check className="w-3 h-3" /> Settle
                      </button>
                      {missingVenmoFor && (
                        <p className="w-full text-[11px] text-slate-500">
                          Add {missingVenmoFor}&apos;s Venmo username above to charge/pay with one
                          tap. Amount and note prefill, you confirm in Venmo, then tap Settle
                          here.
                        </p>
                      )}
                    </div>
                  );
                })}
                {debts.length === 0 && (
                  <p className="text-xs text-slate-500">All settled on this receipt.</p>
                )}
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
                        </p>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </>
      )}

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
