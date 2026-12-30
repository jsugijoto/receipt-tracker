'use client';

import { useEffect, useState, useMemo, useRef } from 'react';
import { postJson } from '@/lib/api';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { Receipt } from '@/lib/types';
import ReceiptCard from '@/components/ReceiptCard';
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

  // Filtered receipts based on search and category
  const filteredReceipts = useMemo(() => {
    return receipts.filter((r) => {
      const matchesSearch =
        r.vendor_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        r.transaction_date.includes(searchQuery);
      const matchesCategory =
        selectedCategory === 'ALL' || r.category?.toLowerCase() === selectedCategory.toLowerCase();
      return matchesSearch && matchesCategory;
    });
  }, [receipts, searchQuery, selectedCategory]);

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

  // Decode one receipt per request. The old single request for up to 50
  // receipts ran past the 60s server limit, the connection dropped, and
  // all the user saw was a spinner then a network error. Per-receipt
  // requests give live progress and partial results if one fails.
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

    let decodedCount = 0;
    let itemsUpdated = 0;
    const failed: string[] = [];

    for (let i = 0; i < queue.length; i++) {
      if (batchCancelRef.current) break;
      const receipt = queue[i];
      setBatchProgress({
        done: i,
        total: queue.length,
        current: receipt.vendor_name || 'receipt',
      });
      try {
        const { res, json } = await postJson(
          '/api/ai/batch-decode',
          { receiptIds: [receipt.id] },
          // No retry: re-running a dropped decode just burns quota.
          // 50s fits inside the server's 60s limit.
          { timeoutMs: 50000, retries: 0 }
        );
        if (!res.ok) throw new Error(json.error || `Server error (${res.status})`);
        if (json.processedCount > 0) {
          decodedCount += json.processedCount;
          itemsUpdated += json.totalItemsUpdated || 0;
          // Mark locally so the banner count ticks down live
          setReceipts((prev) =>
            prev.map((r) =>
              r.id === receipt.id
                ? { ...r, raw_ocr_json: { ...(r.raw_ocr_json || {}), ai_decoded: true } }
                : r
            )
          );
        } else if (Array.isArray(json.failures) && json.failures.length > 0) {
          failed.push(`${receipt.vendor_name || 'Receipt'}: ${json.failures[0].error}`);
        } else {
          // Already decoded on the server; count it as done
          decodedCount += 1;
        }
      } catch (err: any) {
        failed.push(`${receipt.vendor_name || 'Receipt'}: ${err.message}`);
      }
      setBatchProgress({
        done: i + 1,
        total: queue.length,
        current: receipt.vendor_name || 'receipt',
      });
    }

    setBatchProgress(null);
    setIsBatchDecoding(false);

    const stopped = batchCancelRef.current;
    if (decodedCount > 0) {
      // Silent refresh to pick up the real decoded data
      await fetchReceipts(true);
    }
    if (failed.length === 0 && !stopped) {
      setBatchDecodeMessage(
        `✅ Done! Decoded ${decodedCount} receipt${decodedCount === 1 ? '' : 's'} (${itemsUpdated} items clarified).`
      );
    } else if (decodedCount > 0) {
      setBatchDecodeMessage(
        `⚠️ Decoded ${decodedCount} of ${queue.length} receipts (${itemsUpdated} items).` +
          (stopped ? ' Stopped early.' : '') +
          (failed.length > 0 ? ` Failed: ${failed.join(' · ')}` : '')
      );
    } else {
      setBatchDecodeMessage(
        `❌ Couldn't decode any receipts.` +
          (failed.length > 0 ? ` ${failed.join(' · ')}` : '')
      );
    }
  };

  return (
    <div className="space-y-6 pb-16">
      {/* Top Banner & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Expense Overview</h1>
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
                    Decoding {batchProgress.done} of {batchProgress.total}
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
            <p className="text-2xl font-bold text-slate-900">${stats.thisMonthSpent.toFixed(2)}</p>
          </div>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
            <ReceiptIcon className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Total Receipts</span>
            <p className="text-2xl font-bold text-slate-900">{stats.count}</p>
          </div>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center flex-shrink-0">
            <TrendingUp className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Average Receipt</span>
            <p className="text-2xl font-bold text-slate-900">${stats.avg.toFixed(2)}</p>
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
