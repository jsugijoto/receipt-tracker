// Venmo settle links. Venmo has no personal-account API, but its
// payment links prefill recipient/amount/note and open the app:
//   https://venmo.com/?txn=charge&recipients=<user>&amount=<x>
//     &note=<memo>&audience=private
// txn=charge requests money from the recipient (goes to whoever
// opens/confirms it), txn=pay sends money to the recipient. The
// user still confirms in Venmo, nothing moves silently.

/** Strip @ / profile URL, keep the bare username. '' if unusable. */
export function normalizeVenmoUsername(raw: string | null | undefined): string {
  if (!raw) return '';
  let v = String(raw).trim();
  const urlMatch = v.match(/venmo\.com\/(?:u\/)?([A-Za-z0-9_-]+)/i);
  if (urlMatch) v = urlMatch[1];
  v = v.replace(/^@+/, '').trim();
  // Venmo usernames: letters, numbers, hyphens, underscores.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,30}$/.test(v)) return '';
  return v;
}

export function venmoLink(opts: {
  txn: 'charge' | 'pay';
  username: string;
  amount: number;
  note: string;
}): string | null {
  const username = normalizeVenmoUsername(opts.username);
  const amount = Number(opts.amount);
  if (!username || !Number.isFinite(amount) || amount <= 0) return null;
  const params = new URLSearchParams({
    txn: opts.txn,
    recipients: username,
    amount: amount.toFixed(2),
    note: opts.note.slice(0, 200),
    audience: 'private',
  });
  return `https://venmo.com/?${params.toString()}`;
}

// Pre-migration fallback: if the venmo_username column/RPC isn't in
// Supabase yet, remember usernames on this device so links still work.
const LOCAL_KEY = 'venmo-usernames-by-member';

function readLocal(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}');
  } catch {
    return {};
  }
}

export function localVenmoUsername(memberId: string): string {
  if (typeof window === 'undefined') return '';
  return normalizeVenmoUsername(readLocal()[memberId]);
}

export function saveLocalVenmoUsername(memberId: string, username: string) {
  if (typeof window === 'undefined') return;
  const all = readLocal();
  const clean = normalizeVenmoUsername(username);
  if (clean) all[memberId] = clean;
  else delete all[memberId];
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(all));
  } catch {
    // storage full/blocked: links just won't prefill from here
  }
}
