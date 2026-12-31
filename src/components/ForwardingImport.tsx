'use client';
import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { insertReceipt } from '@/lib/receipts';
import { Copy, Check, Loader2, Trash2, Mail } from 'lucide-react';

const DOMAIN = process.env.NEXT_PUBLIC_EMAIL_IMPORT_DOMAIN || 'your-domain.com';

export default function ForwardingImport() {
  const supabase = createClient();
  const [addresses, setAddresses] = useState<any[]>([]);
  const [queue, setQueue] = useState<any[]>([]);
  const [fresh, setFresh] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [setupNeeded, setSetupNeeded] = useState(false);
  const [busy, setBusy] = useState('');

  async function load() {
    const a = await supabase.from('email_import_addresses').select('*').order('label');
    if (a.error) { setSetupNeeded(true); return; }
    setAddresses(a.data || []);
    const q = await supabase.from('email_import_queue').select('*')
      .eq('status', 'pending').order('created_at', { ascending: false }).limit(50);
    setQueue(q.data || []);
  }
  useEffect(() => { load(); }, []);

  async function create(label: string) {
    setBusy(label); setMsg('');
    const { data, error } = await supabase.rpc('create_email_import_address', { p_label: label });
    setBusy('');
    if (error) { setMsg(error.message); return; }
    setFresh((f) => ({ ...f, [label]: `receipts+${data}@${DOMAIN}` }));
    load();
  }
  async function patch(id: string, fields: any) {
    await supabase.from('email_import_addresses').update(fields).eq('id', id);
    load();
  }
  async function confirm(item: any) {
    setBusy(item.id);
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    const p = item.parsed || {};
    let fileName: string | null = null;
    if (item.attachment?.base64) {
      const bytes = Uint8Array.from(atob(item.attachment.base64), (c) => c.charCodeAt(0));
      const ext = item.attachment.mimeType === 'application/pdf' ? 'pdf' : 'jpg';
      fileName = `${user.id}/${Date.now()}_receipt.${ext}`;
      const up = await supabase.storage.from('receipts')
        .upload(fileName, new Blob([bytes], { type: item.attachment.mimeType }), { contentType: item.attachment.mimeType });
      if (up.error) fileName = null;
    }
    const { data: row, error } = await insertReceipt(supabase, {
      user_id: user.id, vendor_name: p.vendor_name || 'Unknown Vendor',
      transaction_date: p.transaction_date || new Date().toISOString().split('T')[0],
      total_amount: Number(p.total_amount) || 0, tax_amount: Number(p.tax_amount) || 0,
      tip_amount: Number(p.tip_amount) || 0, category: p.category || 'Other',
      notes: p.notes || null, image_url: fileName,
      raw_ocr_json: { ...p, tip_aware: true, email_source: { subject: item.subject, from: item.from_addr, message_id: item.message_id, forwarded: true } },
    });
    if (error) { setMsg(error.message); setBusy(''); return; }
    if (Array.isArray(p.items) && p.items.length) {
      await supabase.from('receipt_items').insert(p.items.slice(0, 100).map((i: any) => ({
        receipt_id: row.id, item_description: i.item_description,
        quantity: Number(i.quantity) || 1, unit_price: i.unit_price ?? null,
        total_price: Number(i.total_price) || 0, category: i.category || p.category,
      })));
    }
    await supabase.from('email_import_queue')
      .update({ status: 'saved', receipt_id: row.id, attachment: null }).eq('id', item.id);
    setBusy(''); load();
  }
  async function discard(item: any) {
    await supabase.from('email_import_queue').update({ status: 'discarded', attachment: null }).eq('id', item.id);
    load();
  }

  if (setupNeeded) return (
    <p className="text-xs leading-relaxed text-amber-700">
      One-time setup: run schema.sql section 17 in the Supabase SQL Editor, then reload.
      Full steps in docs/email-forwarding.md in the repo.
    </p>
  );
  return (
    <div className="space-y-3 text-xs leading-relaxed text-slate-500">
      <p>
        Forward receipt emails to your private address below and they land in a preview
        queue here (or auto-save if you turn that on). Only forwarded mail is read, no
        Gmail access. Create the Business address while the Business account is active,
        Personal while Personal is active.
      </p>
      {(['Personal', 'Business'] as const).map((label) => {
        const addr = addresses.find((a) => a.label === label);
        return (
          <div key={label} className="rounded-lg border border-slate-200 p-3">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-700">{label} forwarding address</span>
              <button onClick={() => create(label)} disabled={!!busy}
                className="rounded-md bg-emerald-700 px-2 py-1 font-semibold text-white disabled:opacity-50">
                {busy === label ? '…' : addr ? 'Rotate' : 'Create'}
              </button>
            </div>
            {fresh[label] ? (
              <div className="mt-2 flex items-center gap-2">
                <code className="break-all rounded bg-slate-100 px-2 py-1 text-slate-800">{fresh[label]}</code>
                <button aria-label="Copy address" onClick={() => navigator.clipboard.writeText(fresh[label])}>
                  <Copy className="h-4 w-4" />
                </button>
              </div>
            ) : addr ? (
              <p className="mt-1">receipts+…{addr.token_hint}@{DOMAIN} (full address shown once at creation; Rotate for a new one)
                {addr.last_used_at ? ` · last used ${new Date(addr.last_used_at).toLocaleDateString()}` : ''}</p>
            ) : <p className="mt-1">Not created yet.</p>}
            {addr && (
              <div className="mt-2 space-y-2">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={addr.auto_save}
                    onChange={(e) => patch(addr.id, { auto_save: e.target.checked })} />
                  Auto-save confident receipts (skip preview queue)
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={addr.enabled}
                    onChange={(e) => patch(addr.id, { enabled: e.target.checked })} />
                  Enabled
                </label>
                <div>
                  <span className="font-semibold text-slate-700">Sender allowlist</span> (comma separated,
                  empty = anyone who knows the address; put your own Gmail here for manual forwards)
                  <input defaultValue={(addr.sender_allowlist || []).join(', ')}
                    onBlur={(e) => patch(addr.id, { sender_allowlist: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })}
                    placeholder="you@gmail.com, amazon.com"
                    className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-slate-800" />
                </div>
              </div>
            )}
          </div>
        );
      })}
      {msg && <p className="text-rose-600">{msg}</p>}
      <div>
        <p className="font-semibold text-slate-700">Preview queue ({queue.length})</p>
        {queue.length === 0 && <p>Nothing waiting. Forward a receipt email to test.</p>}
        {queue.map((item) => (
          <div key={item.id} className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-slate-200 p-3">
            <div className="min-w-0">
              <p className="truncate font-semibold text-slate-800">
                {item.parsed?.vendor_name || 'Unknown'} · ${Number(item.parsed?.total_amount || 0).toFixed(2)}
                <span className="ml-2 rounded bg-slate-100 px-1">{item.label}</span>
              </p>
              <p className="truncate">{item.subject} · {item.from_addr} · {item.parsed?.transaction_date}
                {item.attachment ? ' · attachment' : ''}</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <button onClick={() => confirm(item)} disabled={busy === item.id}
                className="rounded-md bg-emerald-700 px-2 py-1 font-semibold text-white disabled:opacity-50">
                {busy === item.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              </button>
              <button onClick={() => discard(item)} aria-label="Discard"
                className="rounded-md border border-slate-300 px-2 py-1"><Trash2 className="h-4 w-4" /></button>
            </div>
          </div>
        ))}
      </div>
      <p className="flex items-center gap-1"><Mail className="h-3 w-3" />
        Setup: Cloudflare domain + Email Routing + Worker, see docs/email-forwarding.md.</p>
    </div>
  );
}
