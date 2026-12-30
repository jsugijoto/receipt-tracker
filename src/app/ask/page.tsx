'use client';

import { useEffect, useRef, useState } from 'react';
import { FolderOpen, MessageCircle, Send, Undo2 } from 'lucide-react';

interface Quota {
  model: string;
  used_today: number;
  free_daily_limit: number;
  stop_at: number;
  remaining: number;
}

interface ActionPreview {
  kind: string;
  title: string;
  summary: string;
  receipt_count: number;
  total: number;
  receipts: { vendor: string; date: string; total: number; from_folder: string | null }[];
  more_receipts: number;
  warnings: string[];
  confirm_label: string;
}

interface Msg {
  role: 'user' | 'assistant';
  text: string;
  meta?: { receipt_count: number; date_range: { from: string; to: string } | null; period_label: string };
  preview?: ActionPreview;
  confirmToken?: string;
  undoToken?: string;
  actionState?: 'pending' | 'working' | 'done' | 'cancelled' | 'undone';
}

const SUGGESTIONS = [
  'What did I spend the most on?',
  'How much did I spend on gas in the last 6 months?',
  'Top vendors this year?',
  'How much have I paid in tips?',
  'Biggest receipts ever?',
  'Move my Costco receipts to a Groceries folder',
  'Create a folder called Japan',
];

export default function AskPage() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [quota, setQuota] = useState<Quota[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch('/api/ai/ask')
      .then((r) => r.json())
      .then((d) => setQuota(d.quota || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, busy]);

  const ask = async (raw: string) => {
    const question = raw.trim();
    if (!question || busy) return;
    setInput('');
    setBusy(true);
    const history = messages.slice(-6).map((m) => ({ role: m.role, text: m.text }));
    setMessages((m) => [...m, { role: 'user', text: question }]);
    try {
      const res = await fetch('/api/ai/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, history }),
      });
      const data = await res.json();
      if (data.quota) setQuota(data.quota);
      setMessages((m) => [
        ...m,
        {
          role: 'assistant',
          text: data.answer || data.error || 'Could not answer that. Try again in a minute.',
          meta: data.meta,
          preview: data.action_preview,
          confirmToken: data.confirm_token,
          actionState: data.confirm_token ? 'pending' : undefined,
        },
      ]);
    } catch {
      setMessages((m) => [
        ...m,
        { role: 'assistant', text: 'Network hiccup. Try again in a minute.' },
      ]);
    } finally {
      setBusy(false);
    }
  };

  // Confirm / undo taps send only the signed token; the server holds
  // the exact plan from the preview, so nothing here can be edited.
  const runAction = async (index: number, kind: 'confirm' | 'undo') => {
    const msg = messages[index];
    const token = kind === 'confirm' ? msg?.confirmToken : msg?.undoToken;
    if (!token || busy) return;
    setBusy(true);
    setMessages((m) => m.map((x, i) => (i === index ? { ...x, actionState: 'working' } : x)));
    try {
      const res = await fetch('/api/ai/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kind === 'confirm' ? { confirm_token: token } : { undo_token: token }),
      });
      const data = await res.json();
      if (data.quota) setQuota(data.quota);
      setMessages((m) => [
        ...m.map((x, i) =>
          i === index
            ? { ...x, actionState: data.error ? 'pending' as const : kind === 'undo' ? 'undone' as const : 'done' as const }
            : x
        ),
        {
          role: 'assistant',
          text: data.answer || data.error || 'That did not go through. Ask again for a fresh preview.',
          undoToken: data.undo_token,
          actionState: data.undo_token ? 'pending' : undefined,
        },
      ]);
    } catch {
      setMessages((m) => [
        ...m.map((x, i) => (i === index ? { ...x, actionState: 'pending' as const } : x)),
        { role: 'assistant', text: 'Network hiccup. Nothing was changed, try the button again.' },
      ]);
    } finally {
      setBusy(false);
    }
  };

  const totalRemaining = quota.reduce((s, q) => s + q.remaining, 0);
  const primary = quota[0];

  return (
    <div className="mx-auto flex max-w-2xl flex-col">
      <div className="mb-3 flex items-center gap-2.5">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
          <MessageCircle className="h-5 w-5" />
        </div>
        <div>
          <h1 className="text-lg font-bold leading-tight text-slate-900">Ask your receipts</h1>
          <p className="text-xs text-slate-500">
            Totals are computed from your data. Folder changes preview first, nothing moves without your confirm.
          </p>
        </div>
      </div>

      {/* Free-plan headroom, shared with OCR and decode. */}
      <div className="mb-4 rounded-xl border border-slate-200 bg-white/70 px-3 py-2 text-xs text-slate-600">
        {quota.length === 0 ? (
          <span>Checking free AI quota…</span>
        ) : totalRemaining > 0 ? (
          <span>
            Free AI left today: <strong className="text-slate-900">{totalRemaining}</strong> requests
            {primary && (
              <>
                {' '}({primary.model}: {primary.remaining} of {primary.stop_at} usable, stops before the{' '}
                {primary.free_daily_limit}/day free limit)
              </>
            )}
            . Shared with scanning and decoding.
          </span>
        ) : (
          <span>
            Free AI quota for today is used up. Ask anyway, you will get the computed answer without
            AI phrasing. Resets midnight Pacific.
          </span>
        )}
      </div>

      {messages.length === 0 && (
        <div className="mb-4 flex flex-wrap gap-2">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              onClick={() => ask(s)}
              className="min-h-11 rounded-full border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-700 shadow-sm transition active:bg-emerald-50"
            >
              {s}
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-3">
        {messages.map((m, i) => (
          <div
            key={i}
            className={
              m.role === 'user'
                ? 'ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-emerald-600 px-4 py-2.5 text-sm text-white shadow-sm'
                : 'mr-auto max-w-[92%] rounded-2xl rounded-bl-md border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-800 shadow-sm'
            }
          >
            <p className="whitespace-pre-wrap">{m.text}</p>
            {m.meta && (
              <p className="mt-2 border-t border-slate-100 pt-1.5 text-[11px] text-slate-400">
                Based on {m.meta.receipt_count} receipts
                {m.meta.date_range ? `, ${m.meta.date_range.from} to ${m.meta.date_range.to}` : ''} (
                {m.meta.period_label})
              </p>
            )}
            {m.preview && (
              <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
                <p className="flex items-center gap-1.5 font-semibold text-slate-900">
                  <FolderOpen className="h-4 w-4" /> {m.preview.title}
                </p>
                {m.preview.receipts.length > 0 && (
                  <ul className="mt-2 space-y-1 text-xs text-slate-700">
                    {m.preview.receipts.map((r, j) => (
                      <li key={j} className="flex justify-between gap-2">
                        <span className="min-w-0 truncate">
                          {r.vendor} · {r.date}
                          {r.from_folder ? ` · from ${r.from_folder}` : ' · unfiled'}
                        </span>
                        <span className="shrink-0 font-mono">${r.total.toFixed(2)}</span>
                      </li>
                    ))}
                    {m.preview.more_receipts > 0 && (
                      <li className="text-slate-500">…and {m.preview.more_receipts} more</li>
                    )}
                    <li className="flex justify-between border-t border-amber-200 pt-1 font-semibold">
                      <span>{m.preview.receipt_count} receipts</span>
                      <span className="font-mono">${m.preview.total.toFixed(2)}</span>
                    </li>
                  </ul>
                )}
                {m.preview.warnings.map((w, j) => (
                  <p key={j} className="mt-1.5 text-xs text-amber-800">{w}</p>
                ))}
                {m.actionState === 'pending' && (
                  <div className="mt-3 flex gap-2">
                    <button
                      onClick={() => runAction(i, 'confirm')}
                      disabled={busy}
                      className="min-h-11 flex-1 rounded-full bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
                    >
                      {m.preview.confirm_label}
                    </button>
                    <button
                      onClick={() =>
                        setMessages((all) =>
                          all.map((x, j) => (j === i ? { ...x, actionState: 'cancelled' } : x))
                        )
                      }
                      disabled={busy}
                      className="min-h-11 rounded-full border border-slate-300 bg-white px-4 py-2 text-sm text-slate-700 disabled:opacity-40"
                    >
                      Cancel
                    </button>
                  </div>
                )}
                {m.actionState === 'working' && <p className="mt-2 text-xs text-slate-500">Working…</p>}
                {m.actionState === 'done' && <p className="mt-2 text-xs font-medium text-emerald-700">Done.</p>}
                {m.actionState === 'cancelled' && (
                  <p className="mt-2 text-xs text-slate-500">Cancelled, nothing changed.</p>
                )}
              </div>
            )}
            {m.undoToken && m.actionState === 'pending' && (
              <button
                onClick={() => runAction(i, 'undo')}
                disabled={busy}
                className="mt-2.5 inline-flex min-h-11 items-center gap-1.5 rounded-full border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 disabled:opacity-40"
              >
                <Undo2 className="h-4 w-4" /> Undo
              </button>
            )}
            {m.actionState === 'undone' && <p className="mt-2 text-xs text-slate-500">Undone.</p>}
          </div>
        ))}
        {busy && (
          <div className="mr-auto rounded-2xl rounded-bl-md border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-500 shadow-sm">
            Crunching your receipts…
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      <div className="sticky bottom-[calc(env(safe-area-inset-bottom)+5.5rem)] mt-4 flex items-end gap-2 sm:bottom-4">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && ask(input)}
          placeholder="Ask, or: move Costco receipts to Groceries"
          className="min-h-12 flex-1 rounded-full border border-slate-200 bg-white px-4 py-3 text-base shadow-md outline-none focus:border-emerald-500"
        />
        <button
          onClick={() => ask(input)}
          disabled={busy || !input.trim()}
          aria-label="Ask"
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white shadow-md transition disabled:opacity-40"
        >
          <Send className="h-5 w-5" />
        </button>
      </div>
    </div>
  );
}
