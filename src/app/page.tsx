'use client';

import { useEffect, useState, useMemo, useRef } from 'react';
import { postJson } from '@/lib/api';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { Receipt } from '@/lib/types';
import ReceiptCard from '@/components/ReceiptCard';
import { duplicateReceiptIds } from '@/lib/duplicates';
import ReceiptDetailModal from '@/components/ReceiptDetailModal';
import {
  Camera,
  DollarSign,
  TrendingUp,
  Receipt as ReceiptIcon,
  Search,
  Filter,
  Loader2,
  Calendar,
  Sparkles,
  CheckCircle2,
  X,
} from 'lucide-react';

export default function DashboardPage() {
  const router = useRouter();
  const supabase = createClient();

  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showDuplicatesOnly, setShowDuplicatesOnly] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [activeReceipt, setActiveReceipt] = useState<Receipt | null>(null);
  const [isBatchDecoding, setIsBatchDecoding] = useState(false);
  const [batchDecodeMessage, setBatchDecodeMessage] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
    current: string;
  } | null>(null);
  const batchCancelRef = useRef(false);

  // Fetch receipts for authenticated user
  const fetchReceipts = async (silent = false) => {
    if (!silent) setLoading(true);
    setLoadError(null);

    // Don't spin forever if the backend is down or still waking up
    const withTimeout = <T,>(promise: PromiseLike<T>) =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Request timed out')), 15000)
        ),
      ]);

    try {
      const {
        data: { user },
        error: authError,
      } = await withTimeout(supabase.auth.getUser());

      // A missing session just means logged out; anything else is a backend problem
      if (
        authError &&
        authError.name !== 'AuthSessionMissingError' &&
        !/session missing/i.test(authError.message)
      ) {
        throw authError;
      }

      if (!user) {
        router.push('/login');
        return;
      }

      const { data, error } = await withTimeout(
        supabase
          .from('receipts')
          .select('*')
          .order('transaction_date', { ascending: false })
      );

      if (error) throw error;
      if (data) setReceipts(data);
    } catch (err: any) {
      setLoadError(
        err?.message
          ? `Couldn't load your receipts (${err.message}). The backend may be down or still waking up — try again in a minute.`
          : "Couldn't load your receipts. The backend may be down or still waking up — try again in a minute."
      );
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    fetchReceipts();
  }, []);

  const duplicateIds = useMemo(() => duplicateReceiptIds(receipts), [receipts]);

  // Filtered receipts based on search and category
  const filteredReceipts = useMemo(() => {
    return receipts.filter((r) => {
      const matchesSearch =
        r.vendor_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        r.transaction_date.includes(searchQuery);
      const matchesCategory =
        selectedCategory === 'ALL' || r.category?.toLowerCase() === selectedCategory.toLowerCase();
      const matchesDuplicate = !showDuplicatesOnly || duplicateIds.has(r.id);
      return matchesSearch && matchesCategory && matchesDuplicate;
    });
  }, [receipts, searchQuery, selectedCategory, showDuplicatesOnly, duplicateIds]);

  // Statistics Calculations
  const stats = useMemo(() => {
    const totalSpent = receipts.reduce((sum, r) => sum + Number(r.total_amount || 0), 0);
    const count = receipts.length;
    const avg = count > 0 ? totalSpent / count : 0;

    // Current month filter
    const currentYearMonth = new Date().toISOString().slice(0, 7); // "2026-09"
    const thisMonthSpent = receipts
      .filter((r) => r.transaction_date.startsWith(currentYearMonth))
      .reduce((sum, r) => sum + Number(r.total_amount || 0), 0);

    return {
      totalSpent,
      thisMonthSpent,
      count,
      avg,
    };
  }, [receipts]);

  // Unique categories
  const categories = useMemo(() => {
    const set = new Set<string>();
    receipts.forEach((r) => {
      if (r.category) set.add(r.category);
    });
    return Array.from(set);
  }, [receipts]);

  const handleReceiptDeleted = (deletedId: string) => {
    setReceipts((prev) => prev.filter((r) => r.id !== deletedId));
  };

  // Count receipts that haven't been AI-decoded yet
  const undecoded = receipts.filter((r) => !r.raw_ocr_json?.ai_decoded);

  // Decode runs on the server, not in this tab. iOS Safari suspends
  // JS and in-flight fetches when the phone locks, so the old
  // client-driven loop died with the screen. Now: one fast enqueue
  // request, then poll the DB for progress. Locking the phone only
  // pauses polling; decoding continues and progress is current when
  // you come back.
  const handleBatchDecode = async () => {
    if (isBatchDecoding) return;
    const queue = [...undecoded];
    if (queue.length === 0) {
      setBatchDecodeMessage('✅ All receipts are already decoded!');
      return;
    }
    setIsBatchDecoding(true);
    setBatchDecodeMessage(null);
    batchCancelRef.current = false;
    setBatchProgress({ done: 0, total: queue.length, current: 'starting on server…' });

    // Keep the screen awake while watching, where supported. Not
    // required anymore, just nicer progress.
    let wakeLock: any = null;
    try {
      wakeLock = await (navigator as any).wakeLock?.request('screen');
    } catch {
      // unsupported / denied; server-side decode doesn't care
    }

    try {
      const { res, json } = await postJson(
        '/api/ai/batch-decode',
        { receiptIds: queue.map((r) => r.id), async: true },
        { timeoutMs: 30000, retries: 0 }
      );
      if (!res.ok) throw new Error(json.error || `Server error (${res.status})`);
      const startedAt = json.startedAt || new Date().toISOString();
      const queueIds = new Set(queue.map((r) => r.id));
      const vendorById = new Map(queue.map((r) => [r.id, r.vendor_name || 'Receipt']));

      // Poll until every queued receipt is decoded or has a fresh
      // error recorded, or progress stalls (server run ended early;
      // tapping Decode All again resumes the rest).
      let lastDone = -1;
      let lastProgressAt = Date.now();
      for (;;) {
        if (batchCancelRef.current) break;
        await new Promise((r) => setTimeout(r, 4000));
        if (document.visibilityState === 'hidden') continue;
        const { data, error } = await supabase
          .from('receipts')
          .select('id, vendor_name, raw_ocr_json')
          .in('id', [...queueIds]);
        if (error || !data) continue;
        const decoded = data.filter((r: any) => r.raw_ocr_json?.ai_decoded);
        const failedRows = data.filter(
          (r: any) =>
            !r.raw_ocr_json?.ai_decoded &&
            r.raw_ocr_json?.ai_decode_error?.at &&
            r.raw_ocr_json.ai_decode_error.at >= startedAt
        );
        const done = decoded.length + failedRows.length;
        const pending = data.filter(
          (r: any) => !decoded.includes(r) && !failedRows.includes(r)
        );
        setBatchProgress({
          done,
          total: queue.length,
          current: pending[0]?.vendor_name || 'finishing…',
        });
        // Tick the banner count down live
        const decodedIds = new Set(decoded.map((r: any) => r.id));
        setReceipts((prev) =>
          prev.map((r) =>
            decodedIds.has(r.id) && !r.raw_ocr_json?.ai_decoded
              ? { ...r, raw_ocr_json: { ...(r.raw_ocr_json || {}), ai_decoded: true } }
              : r
          )
        );
        if (done !== lastDone) {
          lastDone = done;
          lastProgressAt = Date.now();
        }
        if (done >= queue.length) {
          const failed = failedRows.map(
            (r: any) =>
              `${vendorById.get(r.id)}: ${r.raw_ocr_json.ai_decode_error.error}`
          );
          await fetchReceipts(true);
          setBatchDecodeMessage(
            failed.length === 0
              ? `✅ Done! Decoded ${decoded.length} receipt${decoded.length === 1 ? '' : 's'}.`
              : `⚠️ Decoded ${decoded.length} of ${queue.length}. Failed: ${failed.join(' · ')}`
          );
          break;
        }
        if (Date.now() - lastProgressAt > 180000) {
          await fetchReceipts(true);
          setBatchDecodeMessage(
            `⚠️ Decoded ${decoded.length} of ${queue.length} so far; the server run ended before finishing. Tap Decode All again to resume the rest — you can lock your phone, it runs on the server.`
          );
          break;
        }
      }
      if (batchCancelRef.current) {
        // Stop only stops watching; the server run finishes on its own.
        setBatchDecodeMessage(
          'Stopped watching. Decoding continues on the server; refresh in a bit to see results.'
        );
        await fetchReceipts(true);
      }
    } catch (err: any) {
      setBatchDecodeMessage(`❌ Couldn't start decoding. ${err.message}`);
    } finally {
      try {
        await wakeLock?.release();
      } catch {}
      setBatchProgress(null);
      setIsBatchDecoding(false);
    }
  };

  return (
    <div className="space-y-6 pb-16">
      {/* Top Banner & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 font-mono tabular-nums">Expense Overview</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Track and analyze your household receipts with instant AI line-item extraction
          </p>
        </div>

        <Link
          href="/upload"
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-xl shadow-md transition text-sm"
        >
          <Camera className="w-4 h-4" />
          <span>Snap Receipt</span>
        </Link>
      </div>

      {/* AI Retroactive Upgrade Banner */}
      {!loading && (undecoded.length > 0 || isBatchDecoding) && !batchDecodeMessage && (
        <div className="p-4 bg-gradient-to-r from-purple-50 via-indigo-50/50 to-slate-50 border border-purple-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-purple-600 text-white flex items-center justify-center flex-shrink-0 shadow-sm">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <p className="text-sm font-bold text-purple-900">
                ✨ AI Item Decoder Available
              </p>
              <p className="text-xs text-slate-600 mt-0.5">
                {isBatchDecoding && batchProgress ? (
                  <>
                    Decoding on server {batchProgress.done} of {batchProgress.total} — safe to lock your phone
                    {batchProgress.done < batchProgress.total
                      ? ` — working on ${batchProgress.current}…`
                      : '…'}
                  </>
                ) : (
                  <>
                    {undecoded.length} receipt{undecoded.length > 1 ? 's' : ''} haven&apos;t
                    been decoded yet. Clarify cryptic register codes (e.g. &quot;KS ORG EVOO
                    2L&quot;) into plain English for all past receipts at once.
                  </>
                )}
              </p>
              {isBatchDecoding && batchProgress && (
                <div className="mt-2 h-1.5 w-full max-w-xs rounded-full bg-purple-100 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-purple-600 transition-all duration-300"
                    style={{
                      width: `${Math.round((batchProgress.done / Math.max(batchProgress.total, 1)) * 100)}%`,
                    }}
                  />
                </div>
              )}
            </div>
          </div>
          {isBatchDecoding ? (
            <button
              type="button"
              onClick={() => {
                batchCancelRef.current = true;
              }}
              className="flex-shrink-0 self-stretch sm:self-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white border border-purple-300 hover:bg-purple-50 text-purple-700 text-xs font-bold rounded-xl shadow-sm transition"
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                {batchProgress
                  ? `${batchProgress.done}/${batchProgress.total} — Stop`
                  : 'Stop'}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleBatchDecode}
              className="flex-shrink-0 self-stretch sm:self-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold rounded-xl shadow-sm transition"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Decode All Past Receipts</span>
            </button>
          )}
        </div>
      )}

      {/* Result / Dismissable feedback message */}
      {batchDecodeMessage && (
        <div
          className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-sm font-medium shadow-xs ${
            batchDecodeMessage.startsWith('❌')
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : batchDecodeMessage.startsWith('⚠️')
                ? 'bg-amber-50 border-amber-200 text-amber-800'
                : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span>{batchDecodeMessage}</span>
          </div>
          <button
            onClick={() => setBatchDecodeMessage(null)}
            className="text-slate-400 hover:text-slate-600 flex-shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Stats Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-5 bg-white rounded-2xl border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center flex-shrink-0">
            <DollarSign className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">This Month</span>
            <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">${stats.thisMonthSpent.toFixed(2)}</p>
          </div>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
            <ReceiptIcon className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Total Receipts</span>
            <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">{stats.count}</p>
          </div>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center flex-shrink-0">
            <TrendingUp className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Average Receipt</span>
            <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">${stats.avg.toFixed(2)}</p>
          </div>
        </div>
      </div>

      {/* Filters and Search Bar */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute left-3.5 top-3 text-slate-400" />
          <input
            type="text"
            placeholder="Search by store or date (e.g. Costco, 2026-09)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-white border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 shadow-sm transition"
          />
        </div>

        {/* Category Filter Pills */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
          <button
            onClick={() => setSelectedCategory('ALL')}
            className={`px-3 py-1.5 rounded-xl text-xs font-medium transition whitespace-nowrap ${
              selectedCategory === 'ALL'
                ? 'bg-slate-900 text-white shadow-sm'
                : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            All
          </button>
          {duplicateIds.size > 0 && (
            <button
              onClick={() => setShowDuplicatesOnly((v) => !v)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition whitespace-nowrap ${
                showDuplicatesOnly
                  ? 'bg-amber-600 text-white shadow-sm'
                  : 'bg-amber-50 border border-amber-300 text-amber-700 hover:bg-amber-100'
              }`}
            >
              Duplicates ({duplicateIds.size})
            </button>
          )}
          {categories.map((cat) => (
            <button
              key={cat}
              onClick={() => setSelectedCategory(cat)}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium transition whitespace-nowrap ${
                selectedCategory === cat
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {/* Receipts List */}
      <div>
        {loading ? (
          <div className="py-20 text-center text-slate-400 flex flex-col items-center justify-center gap-2">
            <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
            <p className="text-sm">Loading your receipts...</p>
          </div>
        ) : loadError ? (
          <div className="py-16 text-center bg-rose-50 rounded-3xl border border-dashed border-rose-300 p-8">
            <h3 className="font-bold text-rose-800 text-base">Something went wrong</h3>
            <p className="text-xs text-rose-600 mt-1 max-w-sm mx-auto">{loadError}</p>
            <div className="mt-5">
              <button
                type="button"
                onClick={() => fetchReceipts()}
                className="inline-flex items-center gap-2 px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold rounded-xl shadow transition"
              >
                <span>Try Again</span>
              </button>
            </div>
          </div>
        ) : filteredReceipts.length === 0 ? (
          <div className="py-16 text-center bg-white rounded-3xl border border-dashed border-slate-300 p-8">
            <div className="w-14 h-14 rounded-2xl bg-slate-100 text-slate-400 flex items-center justify-center mx-auto mb-3">
              <ReceiptIcon className="w-7 h-7" />
            </div>
            <h3 className="font-bold text-slate-800 text-base">No Receipts Found</h3>
            <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
              {searchQuery || selectedCategory !== 'ALL'
                ? 'No receipts match your search criteria. Try resetting the filters.'
                : 'You have not uploaded any receipts yet. Snap a photo of your first receipt to see the magic!'}
            </p>
            <div className="mt-5">
              <Link
                href="/upload"
                className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-xl shadow transition"
              >
                <Camera className="w-4 h-4" />
                <span>Snap First Receipt</span>
              </Link>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            {filteredReceipts.map((receipt) => (
              <ReceiptCard
                key={receipt.id}
                receipt={receipt}
                isDuplicate={duplicateIds.has(receipt.id)}
                onClick={() => setActiveReceipt(receipt)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Detail Modal */}
      <ReceiptDetailModal
        receipt={activeReceipt}
        onClose={() => setActiveReceipt(null)}
        onDeleted={handleReceiptDeleted}
        onUpdated={(updated) => {
          setReceipts((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          setActiveReceipt(updated);
        }}
      />
    </div>
  );
}
