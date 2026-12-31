// Email receipt import: parse .eml (and crudely .msg) plus pasted email
// text, then extract vendor/date/total/tax/tip/items deterministically.
// No inbound-email service and no Gmail OAuth: forwarding to a unique
// address needs a third-party inbound provider (another account, free
// tiers cap volume and add a webhook to secure), and Gmail import needs
// Google OAuth verification for a restricted scope. Saving the email as
// .eml (Gmail: three dots > Download message; Apple Mail: drag out /
// Save As) or pasting its text gets the same result with zero new
// accounts and zero cost. The API route only calls Gemini when the
// deterministic pass cannot find a total/vendor.

export interface EmailAttachment {
  name: string;
  mimeType: string;
  base64: string;
}

export interface ParsedEmail {
  subject: string;
  from: string;
  date: string; // raw header value
  messageId: string;
  senders: string[]; // From + forwarding headers, for allowlist checks
  text: string;
  attachments: EmailAttachment[];
}

export interface EmailReceipt {
  vendor_name: string;
  transaction_date: string;
  total_amount: number;
  subtotal_amount: number;
  tax_amount: number;
  tip_amount: number;
  category: string;
  notes: string;
  summary: string;
  tip_aware: boolean;
  items: {
    item_description: string;
    raw_description: string;
    quantity: number;
    unit_price?: number;
    total_price: number;
    category?: string;
  }[];
}

// ---------- .eml parsing (RFC 5322 / MIME, good enough for receipts) ----------

function decodeEncodedWords(s: string): string {
  return s.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_m, _cs, enc, data) => {
    try {
      if (enc.toLowerCase() === 'b') return Buffer.from(data, 'base64').toString('utf8');
      return Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_x: string, h: string) =>
        String.fromCharCode(parseInt(h, 16))
      ), 'binary').toString('utf8');
    } catch {
      return data;
    }
  });
}

function decodeQuotedPrintable(s: string): string {
  const bytes: number[] = [];
  const clean = s.replace(/=\r?\n/g, '');
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(clean.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '  ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

interface MimePart {
  headers: Record<string, string>;
  body: string;
}

function splitHeaders(raw: string): MimePart {
  const idx = raw.search(/\r?\n\r?\n/);
  const head = idx >= 0 ? raw.slice(0, idx) : raw;
  const body = idx >= 0 ? raw.slice(idx).replace(/^\r?\n\r?\n/, '') : '';
  const headers: Record<string, string> = {};
  let lastKey = '';
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && lastKey) {
      headers[lastKey] += ' ' + line.trim();
      continue;
    }
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (m) {
      lastKey = m[1].toLowerCase().trim();
      headers[lastKey] = m[2].trim();
    }
  }
  return { headers, body };
}

function headerParam(value: string, param: string): string {
  const m = value.match(new RegExp(`${param}\\*?=(?:"([^"]+)"|([^;\\s]+))`, 'i'));
  let v = (m?.[1] || m?.[2] || '').trim();
  // RFC 2231 charset''percent-encoded form
  const rfc = v.match(/^[^']*'[^']*'(.*)$/);
  if (rfc) {
    try { v = decodeURIComponent(rfc[1]); } catch { v = rfc[1]; }
  }
  return decodeEncodedWords(v);
}

function decodeBody(part: MimePart): Buffer {
  const enc = (part.headers['content-transfer-encoding'] || '').toLowerCase();
  const body = part.body.replace(/\r?\n--[\s\S]*$/, '');
  if (enc.includes('base64')) return Buffer.from(body.replace(/\s/g, ''), 'base64');
  if (enc.includes('quoted-printable')) return Buffer.from(decodeQuotedPrintable(body), 'utf8');
  return Buffer.from(body, 'utf8');
}

export function parseEml(raw: string): ParsedEmail {
  const root = splitHeaders(raw);
  const out: ParsedEmail = {
    subject: decodeEncodedWords(root.headers['subject'] || ''),
    from: decodeEncodedWords(root.headers['from'] || ''),
    date: root.headers['date'] || '',
    messageId: (root.headers['message-id'] || '').replace(/[<>]/g, '').trim(),
    senders: [
      root.headers['from'] || '',
      root.headers['x-forwarded-for'] || '',
      root.headers['resent-from'] || '',
      root.headers['x-original-from'] || '',
    ].filter(Boolean),
    text: '',
    attachments: [],
  };
  const texts: string[] = [];
  const htmls: string[] = [];

  const walk = (part: MimePart, depth: number) => {
    if (depth > 6) return;
    const ctype = (part.headers['content-type'] || 'text/plain').toLowerCase();
    const disposition = (part.headers['content-disposition'] || '').toLowerCase();
    const filename =
      headerParam(part.headers['content-disposition'] || '', 'filename') ||
      headerParam(part.headers['content-type'] || '', 'name');

    if (ctype.startsWith('multipart/')) {
      const boundary = headerParam(part.headers['content-type'] || '', 'boundary');
      if (!boundary) return;
      const chunks = part.body.split('--' + boundary).slice(1);
      for (const chunk of chunks) {
        if (chunk.startsWith('--')) break;
        walk(splitHeaders(chunk.replace(/^\r?\n/, '')), depth + 1);
      }
      return;
    }
    if (ctype.startsWith('message/rfc822')) {
      walk(splitHeaders(part.body), depth + 1);
      return;
    }
    const isAttachment = disposition.includes('attachment') || (!!filename && !ctype.startsWith('text/'));
    if (isAttachment) {
      const buf = decodeBody(part);
      if (buf.length > 0 && buf.length <= 3_500_000) {
        out.attachments.push({
          name: filename || 'attachment',
          mimeType: ctype.split(';')[0].trim(),
          base64: buf.toString('base64'),
        });
      }
      return;
    }
    if (ctype.startsWith('text/html')) htmls.push(htmlToText(decodeBody(part).toString('utf8')));
    else if (ctype.startsWith('text/')) texts.push(decodeBody(part).toString('utf8'));
  };

  walk(root, 0);
  // Prefer the longer of plain/html: many receipt emails ship a stub
  // plain part ("view in browser") with the real receipt in HTML.
  const plain = texts.join('\n').trim();
  const html = htmls.join('\n').trim();
  out.text = html.length > plain.length * 1.5 ? html : plain || html;
  return out;
}

/** .msg is an OLE compound file; full parsing needs a library. Receipt
 *  text is stored as UTF-16LE strings, so pull printable runs out and
 *  let the same extractor work on them. Attachments are not recovered. */
export function extractMsgText(buf: Buffer): string {
  const utf16 = buf.toString('utf16le');
  const runs = utf16.match(/[\x20-\x7e\r\n\t]{8,}/g) || [];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const run of runs) {
    for (const line of run.split(/\r?\n/)) {
      const t = line.trim();
      if (t.length >= 4 && !seen.has(t) && !/^(__substg|__properties|__nameid)/i.test(t)) {
        seen.add(t);
        lines.push(t);
      }
    }
  }
  return lines.join('\n');
}

// ---------- deterministic receipt extraction ----------

const MONEY = String.raw`\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{2})|\d+\.\d{2})`;

function money(s: string): number {
  return Math.round(parseFloat(s.replace(/,/g, '')) * 100) / 100;
}

function findLabeled(text: string, labels: string[]): number {
  for (const label of labels) {
    const re = new RegExp(`${label}[^\\n$\\d]{0,30}${MONEY}`, 'i');
    const m = text.match(re);
    if (m) return money(m[1]);
  }
  return 0;
}

function parseDateValue(s: string): string {
  if (!s) return '';
  const iso = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime()) && d.getFullYear() > 2000 && d.getFullYear() < 2100) {
    return d.toISOString().split('T')[0];
  }
  return '';
}

function vendorFromEmail(from: string, subject: string): string {
  const subj = subject.match(
    /(?:receipt|invoice|order confirmation|payment|purchase)(?:\s+(?:from|at|for))?\s+(?:from\s+)?([A-Z][\w&.' -]{1,40}?)(?:\s*[-–|:,.#]|\s+order|\s*$)/i
  );
  if (subj && !/your|order|receipt/i.test(subj[1])) return subj[1].trim();
  const display = from.match(/^"?([^"<]+?)"?\s*</)?.[1]?.trim();
  const addr = from.match(/@([\w-]+)\./)?.[1] || '';
  const generic = /^(receipts?|orders?|billing|invoice|noreply|no-reply|donotreply|support|hello|team|notifications?|mailer|info|sales|store|shop|payments?)$/i;
  if (display && !generic.test(display) && !display.includes('@')) {
    return display.replace(/\s+(receipts?|orders?|billing)$/i, '').trim();
  }
  if (addr && !generic.test(addr)) {
    return addr.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return display || '';
}

const CATEGORY_HINTS: [RegExp, string][] = [
  [/amazon|walmart|target|costco|best buy|apple store/i, 'Electronics'],
  [/doordash|uber eats|grubhub|restaurant|cafe|coffee|pizza|burger/i, 'Dining'],
  [/shell|chevron|arco|exxon|gas|fuel|uber|lyft|parking|airline|hotel/i, 'Transportation'],
  [/safeway|kroger|grocery|whole foods|trader/i, 'Groceries'],
  [/pharmacy|cvs|walgreens|clinic|dental/i, 'Healthcare'],
  [/netflix|spotify|hulu|steam|ticket/i, 'Entertainment'],
  [/home depot|lowe|hardware/i, 'Home & Hardware'],
  [/electric|water|internet|comcast|verizon|at&t|utility/i, 'Utilities'],
];

const NON_ITEM = /^(estimated\s+)?(subtotal|sub total|total|grand total|order total|tax|sales tax|tip|gratuity|shipping|delivery|discount|savings|balance|amount|payment|change|cash|card|visa|mastercard|amex|order|invoice|receipt|date|qty|quantity|price|item|description)\b/i;

export function extractReceiptFromEmailText(
  text: string,
  meta: { subject?: string; from?: string; date?: string } = {}
): { receipt: EmailReceipt; confident: boolean } {
  const clean = text.replace(/\r/g, '').slice(0, 60_000);
  const subject = meta.subject || '';
  const vendor = vendorFromEmail(meta.from || '', subject);

  const bodyDate =
    clean.match(/(?:order date|transaction date|date of purchase|purchase date|ordered on|date)\s*[:\-]?\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})/i)?.[1] || '';
  const date = parseDateValue(bodyDate) || parseDateValue(meta.date || '') || new Date().toISOString().split('T')[0];

  const total =
    findLabeled(clean, [
      'grand total', 'order total', 'total charged', 'amount charged', 'amount paid',
      'total paid', 'payment total', 'invoice total', 'total due', 'balance due', 'total',
    ]);
  const subtotal = findLabeled(clean, ['subtotal', 'sub total', 'items total', 'merchandise total']);
  const tax = findLabeled(clean, ['estimated tax', 'sales tax', 'tax collected', 'tax']);
  const tip = findLabeled(clean, ['tip', 'gratuity', 'service charge']);
  const shipping = findLabeled(clean, ['shipping(?:\\s*&\\s*handling)?', 'delivery fee', 'delivery']);

  const items: EmailReceipt['items'] = [];
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim().replace(/\s+/g, ' ');
    if (line.length < 4 || line.length > 120) continue;
    const m = line.match(new RegExp(`^(.{3,80}?)\\s{1,}${MONEY}\\s*$`));
    if (!m) continue;
    let desc = m[1].replace(/[:\-–]+$/, '').trim();
    if (NON_ITEM.test(desc) || /https?:|@/.test(desc)) continue;
    const price = money(m[2]);
    if (price <= 0 || (total > 0 && price > total)) continue;
    let qty = 1;
    const qtyMatch = desc.match(/^(\d+)\s*[x×]\s+(.+)$/i) || desc.match(/^(.+?)\s*[x×]\s*(\d+)$/i);
    if (qtyMatch) {
      const n = Number(qtyMatch[1]) || Number(qtyMatch[2]);
      if (n > 0 && n <= 999) {
        qty = n;
        desc = (qtyMatch[2] && Number(qtyMatch[1]) ? qtyMatch[2] : qtyMatch[1]).trim();
      }
    }
    if (desc.length < 3) continue;
    items.push({
      item_description: desc,
      raw_description: line,
      quantity: qty,
      unit_price: qty > 0 ? Math.round((price / qty) * 100) / 100 : price,
      total_price: price,
    });
    if (items.length >= 100) break;
  }
  if (shipping > 0 && items.length > 0 && !items.some((i) => /shipping|delivery/i.test(i.item_description))) {
    items.push({ item_description: 'Shipping', raw_description: 'Shipping', quantity: 1, unit_price: shipping, total_price: shipping });
  }

  const itemsSum = items.reduce((a, i) => a + i.total_price, 0);
  const finalTotal = total || (itemsSum > 0 ? Math.round((itemsSum + tax + tip) * 100) / 100 : 0);
  const category =
    CATEGORY_HINTS.find(([re]) => re.test(`${vendor} ${subject} ${clean.slice(0, 500)}`))?.[1] || 'Other';

  return {
    confident: finalTotal > 0 && !!vendor && total > 0,
    receipt: {
      vendor_name: vendor || 'Unknown Vendor',
      transaction_date: date,
      total_amount: finalTotal,
      subtotal_amount: subtotal || Math.round(itemsSum * 100) / 100,
      tax_amount: tax,
      tip_amount: tip,
      category,
      notes: subject ? `Imported from email: ${subject}`.slice(0, 200) : 'Imported from email',
      summary: subject || `Email receipt from ${vendor || 'unknown vendor'}`,
      tip_aware: true,
      items,
    },
  };
}
