// Shared folders, Splitwise-style: members (owner/editor/viewer),
// invite by email (pending if unregistered), guest participants by
// name only, paid_by, equal/custom splits, balances, settle up.
// Guests keep their member id when claimed by an email invite, so
// their split/settlement history merges into the real account.

import type { Receipt } from '@/lib/types';
import { getReceiptCollectionId } from '@/lib/collections';
import {
  normalizeVenmoUsername,
  localVenmoUsername,
  saveLocalVenmoUsername,
} from '@/lib/venmo';

export type MemberRole = 'owner' | 'editor' | 'viewer';

export interface CollectionMember {
  id: string;
  collection_id: string;
  user_id?: string | null;
  email?: string | null;
  display_name?: string | null;
  venmo_username?: string | null;
  is_guest?: boolean;
  role: MemberRole;
  status: 'pending' | 'accepted';
  created_at: string;
}

export interface ReceiptSplit {
  id: string;
  receipt_id: string;
  collection_id?: string | null;
  member_id?: string | null;
  email?: string | null;
  share_amount: number;
}

export interface Settlement {
  id: string;
  collection_id: string;
  from_member_id?: string | null;
  to_member_id?: string | null;
  from_email?: string | null;
  to_email?: string | null;
  amount: number;
  note?: string | null;
  created_at: string;
}

import { nameFromEmail } from '@/lib/profile';
import { parseCoveredBy, resolveCoverer } from '@/lib/itemSplit';

export function memberLabel(m: CollectionMember): string {
  return m.display_name || nameFromEmail(m.email);
}

/** Member's Venmo username, column first, device fallback second. */
export function memberVenmo(m: CollectionMember): string {
  return normalizeVenmoUsername(m.venmo_username) || localVenmoUsername(m.id);
}

/**
 * Save a member/guest Venmo username. Tries the set_member_venmo RPC
 * (editors/owner or the member themself), then a direct update, then
 * this device only, so it still works before the migration runs.
 */
export async function setMemberVenmo(
  supabase: any,
  memberId: string,
  raw: string
): Promise<{ username: string; error?: string; localOnly?: boolean }> {
  const username = normalizeVenmoUsername(raw);
  if (raw.trim() && !username) {
    return { username: '', error: 'That does not look like a Venmo username.' };
  }
  saveLocalVenmoUsername(memberId, username);
  const rpc = await supabase.rpc('set_member_venmo', {
    p_member: memberId,
    p_username: username || null,
  });
  if (!rpc.error) return { username };
  const direct = await supabase
    .from('collection_members')
    .update({ venmo_username: username || null })
    .eq('id', memberId);
  if (!direct.error) return { username };
  // Column/RPC missing (pre-migration) or RLS: kept on this device.
  return { username, localOnly: true };
}

export async function fetchMembers(
  supabase: any,
  collectionId: string
): Promise<CollectionMember[]> {
  const { data, error } = await supabase
    .from('collection_members')
    .select('*')
    .eq('collection_id', collectionId)
    .order('created_at', { ascending: true });
  if (error) return [];
  return data || [];
}

export async function fetchAllMembers(supabase: any): Promise<CollectionMember[]> {
  const { data, error } = await supabase
    .from('collection_members')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) return [];
  return data || [];
}

/** Claim any pending invites addressed to the signed-in email. */
export async function acceptPendingInvites(supabase: any) {
  try {
    await supabase.rpc('accept_pending_invites');
  } catch {
    // pre-migration: no-op
  }
}

export async function inviteMember(
  supabase: any,
  collectionId: string,
  email: string,
  role: 'editor' | 'viewer',
  claimGuestId?: string | null
): Promise<{ member?: CollectionMember; error?: string }> {
  const { data, error } = await supabase.rpc('invite_to_collection', {
    p_collection: collectionId,
    p_email: email.trim(),
    p_role: role,
    p_claim_member_id: claimGuestId || null,
  });
  if (error) return { error: error.message };
  return { member: data as CollectionMember };
}

export async function addGuest(
  supabase: any,
  collectionId: string,
  name: string
): Promise<{ member?: CollectionMember; error?: string }> {
  const { data, error } = await supabase.rpc('add_guest_to_collection', {
    p_collection: collectionId,
    p_name: name.trim(),
  });
  if (error) return { error: error.message };
  return { member: data as CollectionMember };
}

export async function removeMember(supabase: any, memberId: string) {
  return supabase.from('collection_members').delete().eq('id', memberId);
}

export async function setMemberRole(supabase: any, memberId: string, role: MemberRole) {
  return supabase.from('collection_members').update({ role }).eq('id', memberId);
}

export async function fetchSplits(
  supabase: any,
  collectionId: string
): Promise<ReceiptSplit[]> {
  const { data, error } = await supabase
    .from('receipt_splits')
    .select('*')
    .eq('collection_id', collectionId);
  if (error) return [];
  return data || [];
}

export async function fetchReceiptSplits(
  supabase: any,
  receiptId: string
): Promise<ReceiptSplit[]> {
  const { data, error } = await supabase
    .from('receipt_splits')
    .select('*')
    .eq('receipt_id', receiptId);
  if (error) return [];
  return data || [];
}

/** Replace a receipt's splits (equal or custom amounts per member). */
export async function saveSplits(
  supabase: any,
  receiptId: string,
  collectionId: string,
  shares: { member: CollectionMember; amount: number }[]
) {
  const del = await supabase.from('receipt_splits').delete().eq('receipt_id', receiptId);
  if (del.error) return del;
  const rows = shares
    .filter((s) => s.amount > 0.004)
    .map((s) => ({
      receipt_id: receiptId,
      collection_id: collectionId,
      member_id: s.member.id,
      user_id: s.member.user_id || null,
      email: s.member.email || null,
      share_amount: Number(s.amount.toFixed(2)),
    }));
  if (rows.length === 0) return { error: null };
  return supabase.from('receipt_splits').insert(rows);
}

export async function fetchSettlements(
  supabase: any,
  collectionId: string
): Promise<Settlement[]> {
  const { data, error } = await supabase
    .from('settlements')
    .select('*')
    .eq('collection_id', collectionId)
    .order('created_at', { ascending: false });
  if (error) return [];
  return data || [];
}

export async function addSettlement(
  supabase: any,
  collectionId: string,
  from: CollectionMember,
  to: CollectionMember,
  amount: number,
  note?: string
) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return supabase.from('settlements').insert({
    collection_id: collectionId,
    from_member_id: from.id,
    to_member_id: to.id,
    from_email: from.email || null,
    to_email: to.email || null,
    amount: Number(amount.toFixed(2)),
    note: note || null,
    created_by: user?.id || null,
  });
}

export interface Balance {
  member: CollectionMember;
  paid: number;
  owed: number;
  settledNet: number; // + received settlements, - sent
  net: number; // >0 should receive, <0 owes
  coveredAmount: number; // share someone else treated them to
  coveredByNames: string[];
  coveringAmount: number; // share they absorbed treating others
}

export interface Debt {
  from: CollectionMember;
  to: CollectionMember;
  amount: number;
}

/**
 * Balances for a folder. Receipts with no explicit splits split
 * equally among all members; paid_by defaults to the folder owner.
 * Settlements move money from payer to receiver.
 */
export function computeBalances(
  members: CollectionMember[],
  receipts: Receipt[],
  splits: ReceiptSplit[],
  settlements: Settlement[]
): { balances: Balance[]; debts: Debt[] } {
  const byId = new Map(members.map((m) => [m.id, m]));
  const owner = members.find((m) => m.role === 'owner') || members[0];
  const acc = new Map<string, Balance>(
    members.map((m) => [m.id, { member: m, paid: 0, owed: 0, settledNet: 0, net: 0, coveredAmount: 0, coveredByNames: [], coveringAmount: 0 }])
  );
  const splitsByReceipt = new Map<string, ReceiptSplit[]>();
  splits.forEach((s) => {
    const list = splitsByReceipt.get(s.receipt_id) || [];
    list.push(s);
    splitsByReceipt.set(s.receipt_id, list);
  });

  receipts.forEach((r) => {
    const total = Number(r.total_amount || 0);
    const payerId =
      (r as any).paid_by_member_id && byId.has((r as any).paid_by_member_id)
        ? (r as any).paid_by_member_id
        : members.find(
            (m) =>
              (r as any).paid_by_email &&
              m.email?.toLowerCase() === String((r as any).paid_by_email).toLowerCase()
          )?.id || owner?.id;
    if (payerId && acc.has(payerId)) acc.get(payerId)!.paid += total;

    const explicit = (splitsByReceipt.get(r.id) || []).filter(
      (s) => s.member_id && acc.has(s.member_id)
    );
    const owedBy = new Map<string, number>();
    if (explicit.length > 0) {
      explicit.forEach((s) => {
        owedBy.set(s.member_id!, (owedBy.get(s.member_id!) || 0) + Number(s.share_amount || 0));
      });
    } else if (members.length > 0) {
      const share = total / members.length;
      members.forEach((m) => owedBy.set(m.id, share));
    }
    // Covered ("I'm treating Jess"): their share moves to the
    // coverer, so they owe nothing and get no Venmo charge. Splits
    // saved after covering already fold this in (covered row is 0),
    // so this also fixes equal splits and older saved splits.
    const coveredBy = parseCoveredBy((r as any).raw_ocr_json?.covered_by);
    const valid = new Set(members.map((m) => m.id));
    // Label covered people even when saved splits already folded
    // their share into the coverer (amount then unknown here).
    for (const memberId of Object.keys(coveredBy)) {
      const covererId = valid.has(memberId) ? resolveCoverer(memberId, coveredBy, valid) : null;
      if (!covererId) continue;
      const covered = acc.get(memberId)!;
      const covererName = memberLabel(byId.get(covererId)!);
      if (!covered.coveredByNames.includes(covererName)) covered.coveredByNames.push(covererName);
    }
    for (const [memberId, amount] of Array.from(owedBy.entries())) {
      const covererId = resolveCoverer(memberId, coveredBy, valid);
      if (!covererId || amount <= 0) continue;
      owedBy.set(memberId, 0);
      owedBy.set(covererId, (owedBy.get(covererId) || 0) + amount);
      const covered = acc.get(memberId)!;
      covered.coveredAmount += amount;
      const covererName = memberLabel(byId.get(covererId)!);
      if (!covered.coveredByNames.includes(covererName)) covered.coveredByNames.push(covererName);
      acc.get(covererId)!.coveringAmount += amount;
    }
    owedBy.forEach((amount, memberId) => {
      acc.get(memberId)!.owed += amount;
    });
  });

  settlements.forEach((s) => {
    const amt = Number(s.amount || 0);
    if (s.from_member_id && acc.has(s.from_member_id)) {
      acc.get(s.from_member_id)!.settledNet -= amt;
    }
    if (s.to_member_id && acc.has(s.to_member_id)) {
      acc.get(s.to_member_id)!.settledNet += amt;
    }
  });

  const balances = Array.from(acc.values()).map((b) => ({
    ...b,
    net: Number((b.paid - b.owed - b.settledNet).toFixed(2)),
  }));

  // Greedy simplify: biggest debtor pays biggest creditor.
  const debtors = balances
    .filter((b) => b.net < -0.004)
    .map((b) => ({ member: b.member, amount: -b.net }))
    .sort((a, b) => b.amount - a.amount);
  const creditors = balances
    .filter((b) => b.net > 0.004)
    .map((b) => ({ member: b.member, amount: b.net }))
    .sort((a, b) => b.amount - a.amount);
  const debts: Debt[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].amount, creditors[j].amount);
    if (pay > 0.004) {
      debts.push({
        from: debtors[i].member,
        to: creditors[j].member,
        amount: Number(pay.toFixed(2)),
      });
    }
    debtors[i].amount -= pay;
    creditors[j].amount -= pay;
    if (debtors[i].amount <= 0.004) i++;
    if (creditors[j].amount <= 0.004) j++;
  }

  return { balances, debts };
}

export function folderReceipts(receipts: Receipt[], collectionId: string): Receipt[] {
  return receipts.filter((r) => getReceiptCollectionId(r) === collectionId);
}
