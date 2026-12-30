'use client';

import type { ReceiptItem } from '@/lib/types';
import { memberLabel, type CollectionMember } from '@/lib/sharing';
import { computeItemShares, type CoveredBy, type ItemAssignments } from '@/lib/itemSplit';
import { Users, Heart } from 'lucide-react';

interface Props {
  items: ReceiptItem[];
  assignments: ItemAssignments;
  onChange: (assignments: ItemAssignments) => void;
  members: CollectionMember[];
  tax: number;
  tip: number;
  total: number;
  paidByMemberId: string | null;
  onPaidByChange: (memberId: string | null) => void;
  coveredBy?: CoveredBy;
  onCoveredByChange?: (coveredBy: CoveredBy) => void;
}

/**
 * Assign line items to folder participants. Shared items split among
 * assignees; unassigned items split among everyone. Tax/tip follow
 * each person's subtotal share.
 */
export default function ItemAssignment({
  items,
  assignments,
  onChange,
  members,
  tax,
  tip,
  total,
  paidByMemberId,
  onPaidByChange,
  coveredBy = {},
  onCoveredByChange,
}: Props) {
  const payer = members.find((m) => m.id === paidByMemberId) || members.find((m) => m.role === 'owner') || members[0];
  const { shares, itemsSubtotal } = computeItemShares(items, assignments, members, tax, tip, coveredBy);
  const toggleCovered = (memberId: string) => {
    if (!onCoveredByChange || !payer) return;
    const next = { ...coveredBy };
    if (next[memberId]) delete next[memberId];
    else next[memberId] = payer.id;
    onCoveredByChange(next);
  };
  const sharesTotal = shares.reduce((s, p) => s + p.total, 0);

  const toggle = (itemIdx: number, memberId: string) => {
    const next = items.map((_, i) => [...(assignments[i] || [])]);
    const list = next[itemIdx];
    const at = list.indexOf(memberId);
    if (at >= 0) list.splice(at, 1);
    else list.push(memberId);
    onChange(next);
  };

  if (members.length === 0) {
    return (
      <p className="text-xs text-slate-500">
        Add members or guests to this folder (folder card → people icon) to assign items and split.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-semibold text-slate-600">Paid by</label>
        <select
          value={paidByMemberId || ''}
          onChange={(e) => onPaidByChange(e.target.value || null)}
          className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
        >
          <option value="">Folder owner (default)</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {memberLabel(m)}
              {m.is_guest ? ' (guest)' : ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => onChange(items.map(() => []))}
          className="text-xs font-semibold text-emerald-700 underline"
        >
          Split everything equally
        </button>
      </div>

      {onCoveredByChange && payer && members.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-slate-600 inline-flex items-center gap-1">
            <Heart className="w-3.5 h-3.5 text-rose-500" /> {memberLabel(payer)} is treating:
          </span>
          {members.filter((m) => m.id !== payer.id).map((m) => {
            const on = !!coveredBy[m.id];
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => toggleCovered(m.id)}
                aria-pressed={on}
                className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${
                  on
                    ? 'bg-rose-500 text-white border-rose-500'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-rose-300'
                }`}
              >
                {on ? `Covering ${memberLabel(m)}` : `Cover ${memberLabel(m)}`}
              </button>
            );
          })}
          <span className="text-[11px] text-slate-400 w-full">
            Covered people owe nothing and get no Venmo charge; {memberLabel(payer)} absorbs their share.
          </span>
        </div>
      )}

      <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
        {items.map((item, idx) => {
          const assigned = assignments[idx] || [];
          return (
            <div key={idx} className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-800 truncate">
                  {item.item_description}
                  {Number(item.quantity) > 1 ? ` ×${item.quantity}` : ''}
                </span>
                <span className="text-xs font-mono tabular-nums font-bold flex-shrink-0">
                  ${Number(item.total_price || 0).toFixed(2)}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {members.map((m) => {
                  const on = assigned.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => toggle(idx, m.id)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${
                        on
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-white text-slate-600 border-slate-200 hover:border-emerald-300'
                      }`}
                    >
                      {memberLabel(m)}
                    </button>
                  );
                })}
                {assigned.length === 0 && (
                  <span className="text-[11px] text-slate-400 self-center">
                    shared by everyone
                  </span>
                )}
                {assigned.length > 1 && (
                  <span className="text-[11px] text-slate-400 self-center">
                    split {assigned.length} ways
                  </span>
                )}
              </div>
            </div>
          );
        })}
        {items.length === 0 && (
          <p className="text-xs text-slate-400">No line items; total splits equally.</p>
        )}
      </div>

      {/* Per-person breakdown */}
      <div className="border border-emerald-100 bg-emerald-50/60 rounded-xl overflow-hidden">
        <p className="px-3 py-2 text-[11px] font-bold text-emerald-800 uppercase tracking-wider flex items-center gap-1.5">
          <Users className="w-3.5 h-3.5" /> Per-person share
        </p>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-slate-500 border-y border-emerald-100">
              <th className="text-left font-semibold px-3 py-1.5">Person</th>
              <th className="text-right font-semibold px-2 py-1.5">Items</th>
              <th className="text-right font-semibold px-2 py-1.5">Tax</th>
              <th className="text-right font-semibold px-2 py-1.5">Tip</th>
              <th className="text-right font-semibold px-3 py-1.5">Total</th>
            </tr>
          </thead>
          <tbody className="font-mono tabular-nums">
            {shares.map((p) => (
              <tr key={p.member.id} className="border-b border-emerald-100/60 last:border-0">
                <td className="px-3 py-1.5 font-sans font-medium text-slate-800">
                  {memberLabel(p.member)}
                  {p.coveredById && (
                    <span className="block text-[10px] font-semibold text-rose-600">
                      covered by {memberLabel(members.find((m) => m.id === p.coveredById) || p.member)}
                      {p.coveredAmount ? ` ($${p.coveredAmount.toFixed(2)})` : ''}
                    </span>
                  )}
                  {!!p.coveringAmount && (
                    <span className="block text-[10px] font-semibold text-rose-600">
                      incl. ${p.coveringAmount.toFixed(2)} covering others
                    </span>
                  )}
                </td>
                <td className="text-right px-2 py-1.5">${p.subtotal.toFixed(2)}</td>
                <td className="text-right px-2 py-1.5">${p.tax.toFixed(2)}</td>
                <td className="text-right px-2 py-1.5">${p.tip.toFixed(2)}</td>
                <td className="text-right px-3 py-1.5 font-bold">${p.total.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="px-3 py-1.5 text-[11px] text-slate-500 font-mono tabular-nums">
          Items ${itemsSubtotal.toFixed(2)} + tax ${tax.toFixed(2)} + tip ${tip.toFixed(2)} = $
          {sharesTotal.toFixed(2)}
          {Math.abs(sharesTotal - total) > 0.02
            ? ` (receipt total $${total.toFixed(2)} differs; shares follow items+tax+tip)`
            : ''}
        </p>
      </div>
    </div>
  );
}
