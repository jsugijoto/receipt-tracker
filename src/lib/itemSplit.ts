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
}

export function computeItemShares(
  items: ReceiptItem[],
  assignments: ItemAssignments,
  members: CollectionMember[],
  tax: number,
  tip: number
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

  return { shares, itemsSubtotal: Number(itemsSubtotal.toFixed(2)) };
}
