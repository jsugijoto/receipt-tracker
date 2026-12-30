// Item-level split: assign each line item to participants (shared
// items split equally among assignees, unassigned items split among
// everyone), then tax and tip allocate proportionally to each
// person's item subtotal.

import type { ReceiptItem } from '@/lib/types';
import type { CollectionMember } from '@/lib/sharing';

/** assignments[i] = member ids sharing item i; empty = everyone. */
export type ItemAssignments = string[][];

export interface PersonShare {
  member: CollectionMember;
  subtotal: number;
  tax: number;
  tip: number;
  total: number;
  /** Set when someone else treats this person: total is 0. */
  coveredById?: string;
  coveredAmount?: number;
  /** Total this person absorbs covering others. */
  coveringAmount?: number;
}

/** covered member id -> coverer member id ("I'm treating Jess"). */
export type CoveredBy = Record<string, string>;

export function parseCoveredBy(raw: any): CoveredBy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: CoveredBy = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v && v !== k) out[k] = v;
  }
  return out;
}

/** Follow cover chains (A covered by B, B covered by C -> C), cycle-safe. */
export function resolveCoverer(id: string, coveredBy: CoveredBy, valid: Set<string>): string | null {
  let cur = coveredBy[id];
  const seen = new Set([id]);
  while (cur && valid.has(cur) && !seen.has(cur)) {
    if (!coveredBy[cur]) return cur;
    seen.add(cur);
    cur = coveredBy[cur];
  }
  return null;
}

/**
 * Fold covered people's shares into their coverer: covered total
 * becomes 0 (excluded from balances/Venmo), coverer absorbs it.
 */
export function applyCovered(shares: PersonShare[], coveredBy: CoveredBy): PersonShare[] {
  const valid = new Set(shares.map((s) => s.member.id));
  const out = shares.map((s) => ({ ...s }));
  const byId = new Map(out.map((s) => [s.member.id, s]));
  for (const s of out) {
    const covererId = resolveCoverer(s.member.id, coveredBy, valid);
    if (!covererId || s.total <= 0) continue;
    const coverer = byId.get(covererId)!;
    s.coveredById = covererId;
    s.coveredAmount = s.total;
    coverer.subtotal = Number((coverer.subtotal + s.subtotal).toFixed(2));
    coverer.tax = Number((coverer.tax + s.tax).toFixed(2));
    coverer.tip = Number((coverer.tip + s.tip).toFixed(2));
    coverer.total = Number((coverer.total + s.total).toFixed(2));
    coverer.coveringAmount = Number(((coverer.coveringAmount || 0) + s.total).toFixed(2));
    s.total = 0;
  }
  return out;
}

export function computeItemShares(
  items: ReceiptItem[],
  assignments: ItemAssignments,
  members: CollectionMember[],
  tax: number,
  tip: number,
  coveredBy: CoveredBy = {}
): { shares: PersonShare[]; itemsSubtotal: number } {
  const subtotalByMember = new Map<string, number>(members.map((m) => [m.id, 0]));
  let itemsSubtotal = 0;

  items.forEach((item, idx) => {
    const price = Number(item.total_price) || 0;
    itemsSubtotal += price;
    const assigned = (assignments[idx] || []).filter((id) => subtotalByMember.has(id));
    const targets = assigned.length > 0 ? assigned : members.map((m) => m.id);
    if (targets.length === 0) return;
    const each = price / targets.length;
    targets.forEach((id) => subtotalByMember.set(id, (subtotalByMember.get(id) || 0) + each));
  });

  const shares = members.map((member) => {
    const subtotal = subtotalByMember.get(member.id) || 0;
    const ratio = itemsSubtotal > 0 ? subtotal / itemsSubtotal : 1 / Math.max(members.length, 1);
    const personTax = tax * ratio;
    const personTip = tip * ratio;
    return {
      member,
      subtotal: Number(subtotal.toFixed(2)),
      tax: Number(personTax.toFixed(2)),
      tip: Number(personTip.toFixed(2)),
      total: Number((subtotal + personTax + personTip).toFixed(2)),
    };
  });

  return { shares: applyCovered(shares, coveredBy), itemsSubtotal: Number(itemsSubtotal.toFixed(2)) };
}
