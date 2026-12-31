import { NextRequest, NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { parseEml, extractReceiptFromEmailText, htmlToText, type EmailAttachment } from '@/lib/emailImport';

export const maxDuration = 60;

// Signed webhook for forwarding-address import. Cloudflare Email Routing
// (free, unlimited inbound, needs a domain on Cloudflare) hands mail to
// the Worker in workers/cloudflare-email-inbound.js, which HMAC-signs
// the raw message and POSTs it here. No Gmail OAuth, no mailbox access:
// only mail forwarded to receipts+<token>@domain ever reaches this.
// The token in the address identifies the account; the DB RPC checks
// its hash, the sender allowlist, rate limits and message-id dedupe.
function verify(raw: string, request: NextRequest): boolean {
  const secret = process.env.EMAIL_INBOUND_SECRET;
  if (!secret) return false;
  const ts = request.headers.get('x-timestamp') || '';
  const sig = (request.headers.get('x-signature') || '').replace(/^sha256=/, '');
  if (!ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 600) return false;
  const expected = createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

function tokenFromAddress(to: string): string {
  const local = (to.match(/<?([^<>\s@]+)@/)?.[1] || '').toLowerCase();
  const m = local.match(/\+([a-f0-9]{32,64})$/) || local.match(/-([a-f0-9]{32,64})$/) || local.match(/^([a-f0-9]{32,64})$/);
  return m?.[1] || '';
}

export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (raw.length > 12_000_000) return NextResponse.json({ error: 'too large' }, { status: 413 });
  if (!process.env.EMAIL_INBOUND_SECRET) {
    return NextResponse.json({ error: 'EMAIL_INBOUND_SECRET not set in Vercel env' }, { status: 503 });
  }
  if (!verify(raw, request)) return NextResponse.json({ error: 'bad signature' }, { status: 401 });

  let body: any;
  try { body = JSON.parse(raw); } catch { return NextResponse.json({ error: 'expected JSON' }, { status: 400 }); }

  // Cloudflare Worker shape: { to, from, subject, raw } with raw .eml.
  // Generic shape (Resend/Mailgun-style relays): { to, from, subject,
  // text, html, message_id, attachments:[{name,mimeType,base64}] }.
  let subject = String(body.subject || ''), from = String(body.from || '');
  let date = '', text = String(body.text || ''), messageId = String(body.message_id || body.messageId || '');
  let senders: string[] = [from].filter(Boolean);
  let attachments: EmailAttachment[] = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
  if (body.raw) {
    const parsed = parseEml(String(body.raw));
    subject = parsed.subject || subject; from = parsed.from || from;
    date = parsed.date; text = parsed.text; messageId = parsed.messageId || messageId;
    senders = parsed.senders.length ? parsed.senders : senders;
    attachments = parsed.attachments;
  } else if (!text && body.html) {
    text = htmlToText(String(body.html));
  }
  const to = String(body.to || body.recipient || '');
  const token = tokenFromAddress(to);
  if (!token) return NextResponse.json({ error: 'no import token in recipient address' }, { status: 400 });

  const { receipt, confident } = extractReceiptFromEmailText(text, { subject, from, date });
  const doc = attachments.find((a) => a.mimeType === 'application/pdf' || /^image\/(jpeg|png|webp)$/.test(a.mimeType));
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '',
    { auth: { persistSession: false } }
  );
  const { data, error } = await supabase.rpc('ingest_forwarded_email', {
    p_token: token,
    p_payload: {
      message_id: messageId, from, subject, senders, confident,
      parsed: receipt,
      attachment: doc && doc.base64.length <= 3_500_000
        ? { name: doc.name, mimeType: doc.mimeType, base64: doc.base64 } : null,
    },
  });
  if (error) {
    const missing = /ingest_forwarded_email|schema cache/i.test(error.message);
    return NextResponse.json(
      { error: missing ? 'Run schema.sql section 17 in Supabase SQL Editor' : error.message },
      { status: missing ? 503 : 500 });
  }
  if (!data?.ok) return NextResponse.json({ error: data?.error || 'rejected' }, { status: 403 });
  return NextResponse.json(data);
}
