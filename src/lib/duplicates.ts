import type { Receipt } from './types';

export interface DuplicateCandidate {
  vendor_name: string;
  transaction_date: string;
  total_amount: number;
  image_hash?: string | null;
}

export interface DuplicateMatch {
  receipt: Receipt;
  reason: string;
  score: number;
}

const VENDOR_NOISE = new Set([
  'inc', 'llc', 'ltd', 'corp', 'co', 'company', 'store', 'shop', 'market',
  'the', 'and', 'wholesale', 'warehouse',
]);

export function normalizeVendor(name: string): string {
  return (name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/#\s*\d+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !VENDOR_NOISE.has(w) && !/^\d+$/.test(w))
    .join(' ')
    .trim();
}

function vendorSimilar(a: string, b: string): boolean {
  const na = normalizeVendor(a);
  const nb = normalizeVendor(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  const ta = new Set(na.split(' '));
  const tb = new Set(nb.split(' '));
  const overlap = [...ta].filter((w) => tb.has(w)).length;
  return overlap > 0 && overlap / Math.min(ta.size, tb.size) >= 0.5;
}

function daysApart(a: string, b: string): number {
  const da = Date.parse(a);
  const db = Date.parse(b);
  if (Number.isNaN(da) || Number.isNaN(db)) return Infinity;
  return Math.abs(Math.round((da - db) / 86400000));
}

export function matchDuplicate(
  candidate: DuplicateCandidate,
  receipt: Receipt
): DuplicateMatch | null {
  const existingHash = receipt.raw_ocr_json?.image_hash;
  if (candidate.image_hash && existingHash && candidate.image_hash === existingHash) {
    return { receipt, reason: 'Same photo already saved', score: 100 };
  }

  if (!vendorSimilar(candidate.vendor_name, receipt.vendor_name)) return null;

  const amountDiff = Math.abs(Number(candidate.total_amount) - Number(receipt.total_amount));
  const amountClose =
    amountDiff <= 0.01 ||
    amountDiff <= Math.max(0.5, Number(receipt.total_amount) * 0.01);
  if (!amountClose) return null;

  const days = daysApart(candidate.transaction_date, receipt.transaction_date);
  if (days > 1) return null;

  const exact =
    normalizeVendor(candidate.vendor_name) === normalizeVendor(receipt.vendor_name) &&
    amountDiff <= 0.01 &&
    days === 0;
  return {
    receipt,
    reason: exact
      ? 'Same store, date, and total'
      : `Similar store, total within $${amountDiff.toFixed(2)}, date ${days === 0 ? 'same day' : '1 day apart'}`,
    score: exact ? 90 : 60,
  };
}

export function findDuplicates(
  candidate: DuplicateCandidate,
  existing: Receipt[]
): DuplicateMatch[] {
  return existing
    .map((r) => matchDuplicate(candidate, r))
    .filter((m): m is DuplicateMatch => m !== null)
    .sort((a, b) => b.score - a.score);
}

/** IDs of receipts that look like duplicates of another receipt in the list. */
export function duplicateReceiptIds(receipts: Receipt[]): Set<string> {
  const ids = new Set<string>();
  for (let i = 0; i < receipts.length; i++) {
    for (let j = i + 1; j < receipts.length; j++) {
      const a = receipts[i];
      const b = receipts[j];
      const match = matchDuplicate(
        {
          vendor_name: a.vendor_name,
          transaction_date: a.transaction_date,
          total_amount: Number(a.total_amount),
          image_hash: a.raw_ocr_json?.image_hash,
        },
        b
      );
      if (match) {
        ids.add(a.id);
        ids.add(b.id);
      }
    }
  }
  return ids;
}

export async function hashFile(file: File): Promise<string | null> {
  try {
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}
