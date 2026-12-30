// Tip extraction helpers.
//
// Tip used to be lost two ways: OCR folded total-minus-items into tax, and
// the upload/edit screens recomputed total as items + tax. These helpers keep
// subtotal / tax / tip / total reconciled and recover an implied tip on old
// receipts where the numbers still allow it.

export const round2 = (n: number) => Number((Number(n) || 0).toFixed(2));

export interface AmountBreakdown {
  subtotal_amount: number;
  tax_amount: number;
  tip_amount: number;
  total_amount: number;
  tip_inferred: boolean;
}

/**
 * Reconcile extracted amounts. total_amount is the final amount charged and
 * is never recomputed downward. A positive residual
 * (total - subtotal - tax - tip) is assigned to tip when it looks like one,
 * or to tax only when no tax was extracted, the residual is tax-sized, and
 * it is not a dining receipt (where a residual is far more likely a tip).
 */
export function reconcileAmounts(input: {
  itemsSum: number;
  subtotal?: number | null;
  tax?: number | null;
  tip?: number | null;
  total?: number | null;
  category?: string | null;
}): AmountBreakdown {
  const itemsSum = round2(input.itemsSum);
  let subtotal = round2(input.subtotal ?? 0);
  if (subtotal <= 0) subtotal = itemsSum;
  let tax = round2(input.tax ?? 0);
  let tip = round2(input.tip ?? 0);
  let total = round2(input.total ?? 0);
  if (total <= 0) total = round2(subtotal + tax + tip);

  let tipInferred = false;
  const residual = round2(total - subtotal - tax - tip);
  if (residual > 0.02 && subtotal > 0) {
    const isDining = /dining|food|restaurant/i.test(input.category || '');
    if (tax === 0 && !isDining && residual <= subtotal * 0.12) {
      tax = residual;
    } else if (tip === 0 && residual <= subtotal * 0.6) {
      // Includes handwritten tips the model read into the final total but
      // not into a tip field, plus service charges.
      tip = residual;
      tipInferred = true;
    }
  }

  return {
    subtotal_amount: subtotal,
    tax_amount: tax,
    tip_amount: tip,
    total_amount: total,
    tip_inferred: tipInferred,
  };
}

/** Stored tip: column first, then the raw_ocr_json stash used pre-migration. */
export function getTipAmount(receipt: any): number {
  const stored = Number(receipt?.tip_amount);
  if (Number.isFinite(stored) && stored > 0) return round2(stored);
  const stashed = Number(receipt?.raw_ocr_json?.tip_amount);
  if (Number.isFinite(stashed) && stashed > 0) return round2(stashed);
  return 0;
}

/**
 * Implied tip on an existing receipt: total - items - tax, when that gap is
 * tip-sized. Safe only as a display/backfill hint: old OCR sometimes folded
 * tip into tax (gap is then 0 and nothing is inferred), and a gap can also
 * be a service fee. Callers should label it inferred.
 */
export function impliedTip(receipt: any, itemsSum?: number): number {
  if (getTipAmount(receipt) > 0) return 0;
  const raw = receipt?.raw_ocr_json || {};
  const sum =
    itemsSum ??
    (Array.isArray(raw.items)
      ? raw.items.reduce((acc: number, it: any) => acc + (Number(it.total_price) || 0), 0)
      : Number(raw.subtotal_amount) || 0);
  const subtotal = round2(sum);
  if (subtotal <= 0) return 0;
  const gap = round2(
    (Number(receipt?.total_amount) || 0) - subtotal - (Number(receipt?.tax_amount) || 0)
  );
  if (gap > 0.02 && gap <= subtotal * 0.6) return gap;
  return 0;
}

/** Tip to show for a receipt, plus whether it was inferred from the gap. */
export function displayTip(
  receipt: any,
  itemsSum?: number
): { amount: number; inferred: boolean } {
  const stored = getTipAmount(receipt);
  if (stored > 0) {
    return { amount: stored, inferred: Boolean(receipt?.raw_ocr_json?.tip_inferred) };
  }
  const implied = impliedTip(receipt, itemsSum);
  return { amount: implied, inferred: implied > 0 };
}
