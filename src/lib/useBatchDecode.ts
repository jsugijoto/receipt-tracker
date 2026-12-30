'use client';

import { useRef, useState } from 'react';
import { postJson } from '@/lib/api';

export type DecodeQueueItem = { id: string; vendor_name?: string | null };

// Shared Decode All / Re-decode all runner for Home and Settings.
// Decode runs on the server (async enqueue + DB polling): iOS Safari
// suspends JS when the phone locks, so a client loop would die with
// the screen. Progress is stamped on each receipt
// (raw_ocr_json.ai_decoded_at), which also makes re-decode polling
// work: only receipts stamped after this run started count as done.
export function useBatchDecode(supabase: any, onDone?: () => Promise<void> | void) {
  const [isDecoding, setIsDecoding] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null);
  const cancelRef = useRef(false);
  // A stalled run (quota/time budget) resumes with the same run id:
  // the server skips receipts already stamped with it, so re-decode
  // doesn't redo finished receipts or waste quota.
  const lastRunRef = useRef<{ runId: string; key: string } | null>(null);

  const start = async (queue: DecodeQueueItem[], opts: { force?: boolean } = {}) => {
    if (isDecoding || queue.length === 0) return;
    setIsDecoding(true);
    setMessage(null);
    cancelRef.current = false;
    setProgress({ done: 0, total: queue.length, current: 'starting on server…' });

    let wakeLock: any = null;
    try {
      wakeLock = await (navigator as any).wakeLock?.request('screen');
    } catch {
      // unsupported / denied; server-side decode doesn't care
    }

    try {
      const runKey = `${opts.force ? 'all' : 'new'}:${queue.map((r) => r.id).sort().join(',')}`;
      const runId =
        lastRunRef.current?.key === runKey
          ? lastRunRef.current.runId
          : Math.random().toString(36).slice(2) + Date.now().toString(36);
      lastRunRef.current = { runId, key: runKey };
      const { res, json } = await postJson(
        '/api/ai/batch-decode',
        { receiptIds: queue.map((r) => r.id), async: true, forceAll: !!opts.force, runId },
        { timeoutMs: 30000, retries: 0 }
      );
      if (!res.ok) throw new Error(json.error || `Server error (${res.status})`);
      const startedAt = json.startedAt || new Date().toISOString();
      const queueIds = queue.map((r) => r.id);
      const vendorById = new Map(queue.map((r) => [r.id, r.vendor_name || 'Receipt']));

      let lastDone = -1;
      let lastProgressAt = Date.now();
      for (;;) {
        if (cancelRef.current) break;
        await new Promise((r) => setTimeout(r, 4000));
        if (document.visibilityState === 'hidden') continue;
        const { data, error } = await supabase
          .from('receipts')
          .select('id, vendor_name, raw_ocr_json')
          .in('id', queueIds);
        if (error || !data) continue;
        const decoded = data.filter((r: any) => r.raw_ocr_json?.ai_decode_run === runId);
        const failedRows = data.filter(
          (r: any) =>
            !decoded.includes(r) &&
            r.raw_ocr_json?.ai_decode_error?.at &&
            r.raw_ocr_json.ai_decode_error.at >= startedAt
        );
        const done = decoded.length + failedRows.length;
        const pending = data.filter((r: any) => !decoded.includes(r) && !failedRows.includes(r));
        setProgress({ done, total: queue.length, current: pending[0]?.vendor_name || 'finishing…' });
        if (done !== lastDone) {
          lastDone = done;
          lastProgressAt = Date.now();
        }
        if (done >= queue.length) {
          const failed = failedRows.map(
            (r: any) => `${vendorById.get(r.id)}: ${r.raw_ocr_json.ai_decode_error.error}`
          );
          await onDone?.();
          lastRunRef.current = null;
          setMessage(
            failed.length === 0
              ? `✅ Done! Decoded ${decoded.length} receipt${decoded.length === 1 ? '' : 's'} into plain English.`
              : `⚠️ Decoded ${decoded.length} of ${queue.length}. Failed: ${failed.join(' · ')}`
          );
          break;
        }
        if (Date.now() - lastProgressAt > 180000) {
          await onDone?.();
          setMessage(
            `⚠️ Decoded ${decoded.length} of ${queue.length} so far; the server run ended before finishing (quota or time budget). Tap decode again to resume the rest — already-decoded receipts are skipped, and you can lock your phone, it runs on the server.`
          );
          break;
        }
      }
      if (cancelRef.current) {
        setMessage('Stopped watching. Decoding continues on the server; refresh in a bit to see results.');
        await onDone?.();
      }
    } catch (err: any) {
      setMessage(`❌ Couldn't start decoding. ${err.message}`);
    } finally {
      try {
        await wakeLock?.release();
      } catch {}
      setProgress(null);
      setIsDecoding(false);
    }
  };

  const stopWatching = () => {
    cancelRef.current = true;
  };

  return { isDecoding, message, setMessage, progress, start, stopWatching };
}

// Confirm with the exact count before spending AI quota: one request
// per receipt on Flash-Lite (500/day free), falling back to the next
// model at 95% of its free limit.
export function confirmDecode(count: number, force: boolean): boolean {
  if (count === 0) return false;
  return window.confirm(
    force
      ? `Re-decode all ${count} receipt${count === 1 ? '' : 's'} into plain English?\n\nUses about ${count} AI request${count === 1 ? '' : 's'} (Flash-Lite free tier is 500/day, then it falls back and stops before charging). Original register codes are kept. Safe to lock your phone, it runs on the server.`
      : `Decode ${count} receipt${count === 1 ? '' : 's'} into plain English?\n\nUses about ${count} AI request${count === 1 ? '' : 's'} (Flash-Lite free tier is 500/day, then it falls back and stops before charging). Original register codes are kept. Safe to lock your phone, it runs on the server.`
  );
}
