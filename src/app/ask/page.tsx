'use client';

import { useEffect, useRef, useState } from 'react';
import { MessageCircle, Send } from 'lucide-react';

interface Quota {
  model: string;
  used_today: number;
  free_daily_limit: number;
  stop_at: number;
  remaining: number;
}

interface Msg {
  role: 'user' | 'assistant';
  text: string;
  meta?: { receipt_count: number; date_range: { from: string; to: string } | null; period_label: string };
}

const SUGGESTIONS = [
  'What did I spend the most on?',
  'How much did I spend on gas in the last 6 months?',
  'Top vendors this year?',
  'How much have I paid in tips?',
  'Biggest receipts ever?',
  'Spending by month lately?',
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
            Totals are computed from your data, AI only phrases the answer.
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
          placeholder="How much on gas in the last 6 months?"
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
