'use client';

import { useEffect, useState, useMemo, useRef } from 'react';
import { postJson } from '@/lib/api';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { Receipt } from '@/lib/types';
import ReceiptCard from '@/components/ReceiptCard';
import { duplicateReceiptIds } from '@/lib/duplicates';
import { isRestaurantReceipt, isReprocessed, needsTipReprocess } from '@/lib/restaurants';
import ReceiptDetailModal from '@/components/ReceiptDetailModal';
import SharedFolderPanel from '@/components/SharedFolderPanel';
import { acceptPendingInvites } from '@/lib/sharing';
import { syncMyDisplayName } from '@/lib/profile';
import { updateReceipt } from '@/lib/receipts';
import {
  fetchCollections,
  createCollection,
  renameCollection,
  deleteCollection,
  collectionStats,
  getReceiptCollectionId,
  type Collection,
} from '@/lib/collections';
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
  Folder,
  Users,
  Plus,
  Pencil,
  Trash2,
  CheckSquare,
  FolderInput,
  FolderX,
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
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selectedCollection, setSelectedCollection] = useState<string>('ALL');
  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [sharedFolder, setSharedFolder] = useState<Collection | null>(null);
  const [activeReceipt, setActiveReceipt] = useState<Receipt | null>(null);
  const [isBatchDecoding, setIsBatchDecoding] = useState(false);
  const [batchDecodeMessage, setBatchDecodeMessage] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
    current: string;
  } | null>(null);
  const batchCancelRef = useRef(false);
  const [isReprocessing, setIsReprocessing] = useState(false);
  const [reprocessMessage, setReprocessMessage] = useState<string | null>(null);
  const [reprocessProgress, setReprocessProgress] = useState<{
    done: number;
    total: number;
    current: string;
  } | null>(null);
  const [reprocessSelection, setReprocessSelection] = useState<string[] | null>(null);
  // Bulk filing: select receipts, then add/move/remove folder.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkMessage, setBulkMessage] = useState<string | null>(null);
  const [bulkNewFolder, setBulkNewFolder] = useState('');
  const reprocessCancelRef = useRef(false);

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
      await acceptPendingInvites(supabase);
      syncMyDisplayName(supabase, user).catch(() => null);
      fetchCollections(supabase).then(setCollections);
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
      const matchesCollection =
        selectedCollection === 'ALL' ||
        (selectedCollection === 'NONE'
          ? !getReceiptCollectionId(r)
          : getReceiptCollectionId(r) === selectedCollection);
      return matchesSearch && matchesCategory && matchesDuplicate && matchesCollection;
    });
  }, [receipts, searchQuery, selectedCategory, showDuplicatesOnly, duplicateIds, selectedCollection]);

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

  const handleCreateFolder = async () => {
    setFolderError(null);
    const { collection, error } = await createCollection(supabase, newFolderName);
    if (error || !collection) {
      setFolderError(error || 'Could not create folder.');
      return;
    }
    setCollections((prev) => [...prev, collection]);
    setSelectedCollection(collection.id);
    setNewFolderName('');
    setShowNewFolder(false);
  };

  const handleRenameFolder = async (col: Collection) => {
    const name = prompt('Rename folder', col.name);
    if (!name || name.trim() === col.name) return;
    const { error } = await renameCollection(supabase, col.id, name);
    if (error) {
      setFolderError(error.message);
      return;
    }
    setCollections((prev) => prev.map((c) => (c.id === col.id ? { ...c, name: name.trim() } : c)));
  };

  const handleDeleteFolder = async (col: Collection) => {
    if (!confirm(`Delete folder "${col.name}"? Receipts inside are kept, just unfiled.`)) return;
    const { error } = await deleteCollection(supabase, col.id);
    if (error) {
      setFolderError(error.message);
      return;
    }
    setCollections((prev) => prev.filter((c) => c.id !== col.id));
    setReceipts((prev) =>
      prev.map((r) => (getReceiptCollectionId(r) === col.id ? { ...r, collection_id: null } : r))
    );
    if (selectedCollection === col.id) setSelectedCollection('ALL');
  };

  const toggleSelected = (id: string) =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds([]);
    setShowFolderPicker(false);
  };

  /**
   * Bulk add/move/remove folder for selected receipts. targetId null
   * removes from folder (single-receipt split groups are left alone,
   * they aren't folders). Moving a split receipt into a folder keeps
   * its split history in the hidden group; the folder splits it
   * equally until items are reassigned in the receipt.
   */
  const handleBulkMove = async (targetId: string | null, targetName?: string) => {
    if (bulkBusy || selectedIds.length === 0) return;
    const realFolderIds = new Set(collections.map((c) => c.id));
    const targets = receipts.filter((r) => {
      if (!selectedIds.includes(r.id)) return false;
      if (targetId === null) {
        const cur = getReceiptCollectionId(r);
        return !!cur && realFolderIds.has(cur);
      }
      return getReceiptCollectionId(r) !== targetId;
    });
    if (targets.length === 0) {
      setBulkMessage(
        targetId === null
          ? 'None of the selected receipts are in a folder.'
          : 'Selected receipts are already in that folder.'
      );
      setShowFolderPicker(false);
      return;
    }
    setBulkBusy(true);
    setBulkMessage(null);
    let ok = 0;
    const okIds = new Set<string>();
    const failed: string[] = [];
    for (const r of targets) {
      const { error } = await updateReceipt(supabase, r.id, {
        collection_id: targetId,
        raw_ocr_json: { ...(r.raw_ocr_json || {}), collection_id: targetId },
      });
      if (error) failed.push(r.vendor_name);
      else { ok++; okIds.add(r.id); }
    }
    if (ok > 0) {
      setReceipts((prev) =>
        prev.map((r) =>
          okIds.has(r.id)
            ? {
                ...r,
                collection_id: targetId,
                raw_ocr_json: { ...(r.raw_ocr_json || {}), collection_id: targetId },
              }
            : r
        )
      );
    }
    setBulkBusy(false);
    setShowFolderPicker(false);
    setBulkMessage(
      failed.length === 0
        ? targetId === null
          ? `Removed ${ok} receipt${ok === 1 ? '' : 's'} from folder.`
          : `Filed ${ok} receipt${ok === 1 ? '' : 's'} in ${targetName || 'folder'}.`
        : `Filed ${ok}, couldn't move: ${failed.join(', ')}`
    );
    exitSelectMode();
  };

  const handleBulkNewFolder = async () => {
    if (!bulkNewFolder.trim() || bulkBusy) return;
    setBulkBusy(true);
    const { collection, error } = await createCollection(supabase, bulkNewFolder);
    setBulkBusy(false);
    if (error || !collection) {
      setBulkMessage(error || 'Could not create folder.');
      return;
    }
    setCollections((prev) => [...prev, collection]);
    setBulkNewFolder('');
    await handleBulkMove(collection.id, collection.name);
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

  // Only pre-tip-fix restaurant receipts need re-OCR. New uploads are
  // scanned tip-aware already, and reprocessed ones are done; failed
  // attempts stay pending so they can be retried. Banner hides itself
  // once nothing is pending.
  const diningReceipts = receipts.filter((r) => isRestaurantReceipt(r));
  const diningPendingAll = diningReceipts.filter((r) => needsTipReprocess(r));
  const diningWithImage = diningPendingAll.filter((r) => r.image_url);
  const diningPending = diningWithImage;
  const diningNoImage = diningPendingAll.length - diningWithImage.length;
  const selectedReprocessIds =
    reprocessSelection ?? diningPending.map((r) => r.id);
  const toggleReprocessId = (id: string) =>
    setReprocessSelection(
      selectedReprocessIds.includes(id)
        ? selectedReprocessIds.filter((x) => x !== id)
        : [...selectedReprocessIds, id]
    );

  // Server-side like batch decode: enqueue once, poll progress.
  // Safe to lock the phone; results land in the DB either way.
  const handleReprocess = async () => {
    if (isReprocessing || selectedReprocessIds.length === 0) return;
    const queue = diningWithImage.filter((r) => selectedReprocessIds.includes(r.id));
    const force = queue.some((r) => isReprocessed(r));
    setIsReprocessing(true);
    setReprocessMessage(null);
    reprocessCancelRef.current = false;
    setReprocessProgress({ done: 0, total: queue.length, current: 'starting on server…' });

    let wakeLock: any = null;
    try {
      wakeLock = await (navigator as any).wakeLock?.request('screen');
    } catch {}

    try {
      const { res, json } = await postJson(
        '/api/ai/reprocess-restaurants',
        { receiptIds: queue.map((r) => r.id), force },
        { timeoutMs: 30000, retries: 0 }
      );
      if (!res.ok) throw new Error(json.error || `Server error (${res.status})`);
      if (!json.queued) {
        setReprocessMessage(`✅ ${json.message || 'Nothing to reprocess.'}`);
        await fetchReceipts(true);
        return;
      }
      const startedAt = json.startedAt || new Date().toISOString();
      const queueIds = queue.map((r) => r.id);
      const vendorById = new Map(queue.map((r) => [r.id, r.vendor_name || 'Receipt']));
      let lastDone = -1;
      let lastProgressAt = Date.now();
      for (;;) {
        if (reprocessCancelRef.current) break;
        await new Promise((r) => setTimeout(r, 4000));
        if (document.visibilityState === 'hidden') continue;
        const { data, error } = await supabase
          .from('receipts')
          .select('id, vendor_name, raw_ocr_json')
          .in('id', queueIds);
        if (error || !data) continue;
        const doneRows = data.filter(
          (r: any) => r.raw_ocr_json?.reprocessed_at >= startedAt
        );
        const failedRows = data.filter(
          (r: any) =>
            !(r.raw_ocr_json?.reprocessed_at >= startedAt) &&
            r.raw_ocr_json?.reprocess_error?.at >= startedAt
        );
        const done = doneRows.length + failedRows.length;
        const pending = data.filter(
          (r: any) => !doneRows.includes(r) && !failedRows.includes(r)
        );
        setReprocessProgress({
          done,
          total: queue.length,
          current: pending[0]?.vendor_name || 'finishing…',
        });
        if (done !== lastDone) {
          lastDone = done;
          lastProgressAt = Date.now();
        }
        if (done >= queue.length) {
          const failed = failedRows.map(
            (r: any) => `${vendorById.get(r.id)}: ${r.raw_ocr_json.reprocess_error.error}`
          );
          setReprocessSelection(null);
          await fetchReceipts(true);
          setReprocessMessage(
            failed.length === 0
              ? `✅ Done! Reprocessed ${doneRows.length} restaurant receipt${doneRows.length === 1 ? '' : 's'} with tip-aware OCR.`
              : `⚠️ Reprocessed ${doneRows.length} of ${queue.length}. Failed: ${failed.join(' · ')}`
          );
          break;
        }
        if (Date.now() - lastProgressAt > 180000) {
          await fetchReceipts(true);
          setReprocessMessage(
            `⚠️ Reprocessed ${doneRows.length} of ${queue.length} so far; the server run ended before finishing. Tap Reprocess again to resume the rest — you can lock your phone, it runs on the server.`
          );
          break;
        }
      }
      if (reprocessCancelRef.current) {
        setReprocessMessage(
          'Stopped watching. Reprocessing continues on the server; refresh in a bit to see results.'
        );
        await fetchReceipts(true);
      }
    } catch (err: any) {
      setReprocessMessage(`❌ Couldn't start reprocessing. ${err.message}`);
    } finally {
      try {
        await wakeLock?.release();
      } catch {}
      setReprocessProgress(null);
      setIsReprocessing(false);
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

      
      {/* Reprocess restaurant receipts with tip-aware OCR */}
      {!loading && diningWithImage.length > 0 && (diningPending.length > 0 || isReprocessing) && !reprocessMessage && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-amber-900">🍽️ Reprocess restaurant receipts</p>
              <p className="text-xs text-slate-600 mt-0.5">
                {isReprocessing && reprocessProgress ? (
                  <>
                    Reprocessing on server {reprocessProgress.done} of {reprocessProgress.total} — safe to lock your phone
                    {reprocessProgress.done < reprocessProgress.total
                      ? ` — working on ${reprocessProgress.current}…`
                      : '…'}
                  </>
                ) : (
                  <>
                    {diningPending.length} older dining receipt{diningPending.length === 1 ? '' : 's'} from
                    before tip-aware scanning can be re-read from the stored photo, so tips folded
                    into tax get separated. New receipts already handle tips. Vendor, date,
                    category, tags, and notes stay as you have them.
                    {diningNoImage > 0 && ` ${diningNoImage} dining receipt${diningNoImage === 1 ? ' has' : 's have'} no stored image and can't be reprocessed.`}
                  </>
                )}
              </p>
              {isReprocessing && reprocessProgress && (
                <div className="mt-2 h-1.5 w-full max-w-xs rounded-full bg-amber-100 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-amber-600 transition-all duration-300"
                    style={{ width: `${Math.round((reprocessProgress.done / Math.max(reprocessProgress.total, 1)) * 100)}%` }}
                  />
                </div>
              )}
            </div>
            {isReprocessing ? (
              <button
                type="button"
                onClick={() => { reprocessCancelRef.current = true; }}
                className="flex-shrink-0 self-stretch sm:self-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white border border-amber-300 hover:bg-amber-100 text-amber-800 text-xs font-bold rounded-xl shadow-sm transition"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{reprocessProgress ? `${reprocessProgress.done}/${reprocessProgress.total} — Stop` : 'Stop'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleReprocess}
                disabled={selectedReprocessIds.length === 0}
                className="flex-shrink-0 self-stretch sm:self-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl shadow-sm transition"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Reprocess selected ({selectedReprocessIds.length})</span>
              </button>
            )}
          </div>
          {!isReprocessing && (
            <div className="mt-3">
              <div className="flex gap-2 text-[11px] font-semibold">
                <button type="button" onClick={() => setReprocessSelection(diningPending.map((r) => r.id))} className="text-amber-800 underline">
                  Select all pending ({diningPending.length})
                </button>
                <button type="button" onClick={() => setReprocessSelection([])} className="text-slate-500 underline">
                  None
                </button>
              </div>
              <div className="mt-2 max-h-44 overflow-y-auto space-y-1 pr-1">
                {diningWithImage.map((r) => (
                  <label key={r.id} className="flex items-center gap-2 text-xs text-slate-700 bg-white/70 border border-amber-100 rounded-lg px-2.5 py-2">
                    <input
                      type="checkbox"
                      checked={selectedReprocessIds.includes(r.id)}
                      onChange={() => toggleReprocessId(r.id)}
                      className="w-4 h-4 accent-amber-600 flex-shrink-0"
                    />
                    <span className="font-medium truncate">{r.vendor_name}</span>
                    <span className="text-slate-400 font-mono tabular-nums flex-shrink-0">{r.transaction_date}</span>
                    <span className="ml-auto font-mono tabular-nums flex-shrink-0">${Number(r.total_amount).toFixed(2)}</span>
                    {r.raw_ocr_json?.reprocess_error && (
                      <span className="text-[10px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-full px-1.5 py-0.5 flex-shrink-0">
                        failed last try
                      </span>
                    )}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {reprocessMessage && (
        <div
          className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-sm font-medium shadow-xs ${
            reprocessMessage.startsWith('❌')
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : reprocessMessage.startsWith('⚠️')
                ? 'bg-amber-50 border-amber-200 text-amber-800'
                : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span>{reprocessMessage}</span>
          </div>
          <button onClick={() => setReprocessMessage(null)} className="text-slate-400 hover:text-slate-600 flex-shrink-0">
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

      {/* Folders / Collections */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5">
            <Folder className="w-4 h-4 text-emerald-600" /> Folders
          </h3>
          <button
            type="button"
            onClick={() => setShowNewFolder((v) => !v)}
            className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2.5 py-1.5 rounded-xl transition"
          >
            <Plus className="w-3.5 h-3.5" /> New folder
          </button>
        </div>
        {showNewFolder && (
          <div className="flex gap-2 mb-3">
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleCreateFolder()}
              placeholder="e.g. Japan, Wedding, Work"
              autoFocus
              className="flex-1 min-w-0 px-3 py-2 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
            />
            <button
              type="button"
              onClick={handleCreateFolder}
              disabled={!newFolderName.trim()}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl flex-shrink-0"
            >
              Create
            </button>
          </div>
        )}
        {folderError && <p className="text-xs text-rose-600 mb-2">{folderError}</p>}
        <div className="flex gap-2.5 overflow-x-auto pb-1 scrollbar-none">
          <button
            type="button"
            onClick={() => setSelectedCollection('ALL')}
            className={`flex-shrink-0 text-left p-3.5 rounded-2xl border w-36 transition ${
              selectedCollection === 'ALL'
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                : 'bg-white border-slate-200 hover:border-emerald-300'
            }`}
          >
            <Folder className="w-5 h-5 mb-1.5" />
            <p className="text-sm font-bold truncate">All receipts</p>
            <p className={`text-[11px] font-mono tabular-nums ${selectedCollection === 'ALL' ? 'text-emerald-100' : 'text-slate-500'}`}>
              {receipts.length} · ${stats.totalSpent.toFixed(2)}
            </p>
          </button>
          <button
            type="button"
            onClick={() => setSelectedCollection(selectedCollection === 'NONE' ? 'ALL' : 'NONE')}
            className={`flex-shrink-0 text-left p-3.5 rounded-2xl border w-36 transition ${
              selectedCollection === 'NONE'
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                : 'bg-white border-dashed border-slate-300 hover:border-emerald-300'
            }`}
          >
            <FolderX className="w-5 h-5 mb-1.5" />
            <p className="text-sm font-bold truncate">No folder</p>
            <p className={`text-[11px] font-mono tabular-nums ${selectedCollection === 'NONE' ? 'text-emerald-100' : 'text-slate-500'}`}>
              {receipts.filter((r) => !getReceiptCollectionId(r)).length} unfiled
            </p>
            <p className={`text-[11px] ${selectedCollection === 'NONE' ? 'text-emerald-100' : 'text-slate-400'}`}>
              tap Select below to file in bulk
            </p>
          </button>
          {collections.map((col) => {
            const cs = collectionStats(receipts, col.id);
            const active = selectedCollection === col.id;
            return (
              <div
                key={col.id}
                onClick={() => setSelectedCollection(active ? 'ALL' : col.id)}
                className={`flex-shrink-0 text-left p-3.5 rounded-2xl border w-44 cursor-pointer transition ${
                  active
                    ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                    : 'bg-white border-slate-200 hover:border-emerald-300'
                }`}
              >
                <div className="flex items-start justify-between">
                  <Folder className="w-5 h-5 mb-1.5" />
                  <span className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                    <button type="button" title="Share / balances" onClick={() => setSharedFolder(col)} className={`p-1 rounded-lg ${active ? 'hover:bg-emerald-500' : 'text-slate-400 hover:bg-emerald-50 hover:text-emerald-700'}`}>
                      <Users className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" title="Rename" onClick={() => handleRenameFolder(col)} className={`p-1 rounded-lg ${active ? 'hover:bg-emerald-500' : 'text-slate-400 hover:bg-slate-100'}`}>
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" title="Delete folder" onClick={() => handleDeleteFolder(col)} className={`p-1 rounded-lg ${active ? 'hover:bg-emerald-500' : 'text-slate-400 hover:bg-rose-50 hover:text-rose-600'}`}>
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </span>
                </div>
                <p className="text-sm font-bold truncate">{col.emoji ? `${col.emoji} ` : ''}{col.name}</p>
                <p className={`text-[11px] font-mono tabular-nums ${active ? 'text-emerald-100' : 'text-slate-500'}`}>
                  {cs.count} receipt{cs.count === 1 ? '' : 's'} · ${cs.total.toFixed(2)}
                </p>
                {cs.from && (
                  <p className={`text-[11px] font-mono tabular-nums ${active ? 'text-emerald-100' : 'text-slate-400'}`}>
                    {cs.from}{cs.to && cs.to !== cs.from ? ` → ${cs.to}` : ''}
                  </p>
                )}
              </div>
            );
          })}
          {collections.length === 0 && (
            <p className="text-xs text-slate-400 self-center">
              No folders yet. Make one for a trip or project, e.g. Japan.
            </p>
          )}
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

      {bulkMessage && (
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-2xl border text-xs font-medium bg-emerald-50 border-emerald-200 text-emerald-800">
          <span>{bulkMessage}</span>
          <button onClick={() => setBulkMessage(null)} className="text-slate-400 hover:text-slate-600 flex-shrink-0">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Receipts List */}
      <div>
        <div className="flex items-center justify-between mb-2.5">
          <h3 className="text-sm font-bold text-slate-800">
            {selectMode
              ? `${selectedIds.length} selected`
              : selectedCollection === 'NONE'
                ? 'Unfiled receipts'
                : 'Receipts'}
          </h3>
          <div className="flex items-center gap-2">
            {selectMode && (
              <>
                <button
                  type="button"
                  onClick={() => setSelectedIds(filteredReceipts.map((r) => r.id))}
                  className="text-xs font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2.5 py-1.5 rounded-xl transition"
                >
                  Select all shown ({filteredReceipts.length})
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="text-xs font-semibold text-slate-600 bg-white border border-slate-200 px-2.5 py-1.5 rounded-xl transition"
                >
                  Clear
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
              className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1.5 rounded-xl border transition ${
                selectMode
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border-emerald-200'
              }`}
            >
              <CheckSquare className="w-3.5 h-3.5" /> {selectMode ? 'Done' : 'Select'}
            </button>
          </div>
        </div>
        {!selectMode && (
          <p className="text-[11px] text-slate-400 mb-2.5">
            Tip: tap Select to add existing receipts to a folder in bulk, or open a receipt to
            file just that one.
          </p>
        )}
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
                collectionName={collections.find((c) => c.id === getReceiptCollectionId(receipt))?.name || null}
                selectMode={selectMode}
                selected={selectedIds.includes(receipt.id)}
                onClick={() =>
                  selectMode ? toggleSelected(receipt.id) : setActiveReceipt(receipt)
                }
              />
            ))}
          </div>
        )}
      </div>

      {/* Bulk action bar, floats above the tab pill */}
      {selectMode && selectedIds.length > 0 && (
        <div className="fixed left-1/2 -translate-x-1/2 bottom-28 sm:bottom-8 z-40 flex items-center gap-2 bg-slate-900 text-white rounded-2xl shadow-xl px-3 py-2.5 max-w-[calc(100vw-2rem)]">
          <span className="text-xs font-bold whitespace-nowrap">
            {selectedIds.length} selected
          </span>
          <button
            type="button"
            disabled={bulkBusy}
            onClick={() => setShowFolderPicker(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-11 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-bold rounded-xl whitespace-nowrap"
          >
            <FolderInput className="w-4 h-4" /> Add to folder
          </button>
          <button
            type="button"
            disabled={bulkBusy}
            onClick={() => handleBulkMove(null)}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-11 bg-white/10 hover:bg-white/20 disabled:opacity-40 text-xs font-semibold rounded-xl whitespace-nowrap"
          >
            <FolderX className="w-4 h-4" /> Remove
          </button>
          <button
            type="button"
            onClick={exitSelectMode}
            className="p-2 rounded-xl hover:bg-white/10"
            aria-label="Cancel selection"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Folder picker for bulk filing */}
      {showFolderPicker && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-slate-900/50 backdrop-blur-sm">
          <div className="bg-white rounded-t-3xl sm:rounded-2xl shadow-xl max-w-md w-full max-h-[88dvh] flex flex-col overflow-hidden border border-slate-200">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div>
                <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <FolderInput className="w-5 h-5 text-emerald-600" /> Add to folder
                </h2>
                <p className="text-xs text-slate-500">
                  {selectedIds.length} receipt{selectedIds.length === 1 ? '' : 's'} selected.
                  Picking a folder also moves receipts out of their current one.
                </p>
              </div>
              <button
                onClick={() => setShowFolderPicker(false)}
                className="p-2 rounded-xl hover:bg-slate-100 text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="overflow-y-auto p-4 space-y-2">
              {collections.map((col) => {
                const cs = collectionStats(receipts, col.id);
                const already = receipts.filter(
                  (r) => selectedIds.includes(r.id) && getReceiptCollectionId(r) === col.id
                ).length;
                return (
                  <button
                    key={col.id}
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => handleBulkMove(col.id, col.name)}
                    className="w-full flex items-center gap-3 text-left p-3.5 rounded-2xl border border-slate-200 hover:border-emerald-400 hover:bg-emerald-50/50 disabled:opacity-40 transition"
                  >
                    <Folder className="w-5 h-5 text-emerald-600 flex-shrink-0" />
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-bold truncate">
                        {col.emoji ? `${col.emoji} ` : ''}
                        {col.name}
                      </span>
                      <span className="block text-[11px] text-slate-500 font-mono tabular-nums">
                        {cs.count} receipt{cs.count === 1 ? '' : 's'} · ${cs.total.toFixed(2)}
                        {already > 0 ? ` · ${already} already here` : ''}
                      </span>
                    </span>
                    {bulkBusy && <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />}
                  </button>
                );
              })}
              {collections.length === 0 && (
                <p className="text-xs text-slate-500">No folders yet. Create one below.</p>
              )}
              <div className="flex gap-2 pt-1">
                <input
                  type="text"
                  value={bulkNewFolder}
                  onChange={(e) => setBulkNewFolder(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleBulkNewFolder()}
                  placeholder="New folder, e.g. Japan"
                  className="flex-1 min-w-0 px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                />
                <button
                  type="button"
                  disabled={bulkBusy || !bulkNewFolder.trim()}
                  onClick={handleBulkNewFolder}
                  className="inline-flex items-center gap-1 px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl flex-shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" /> Create + file
                </button>
              </div>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => handleBulkMove(null)}
                className="w-full flex items-center gap-3 text-left p-3.5 rounded-2xl border border-dashed border-slate-300 hover:border-rose-300 hover:bg-rose-50/50 disabled:opacity-40 transition"
              >
                <FolderX className="w-5 h-5 text-slate-500 flex-shrink-0" />
                <span className="text-sm font-semibold">Remove from folder</span>
              </button>
              {receipts.some(
                (r) =>
                  selectedIds.includes(r.id) &&
                  r.raw_ocr_json?.single_split_collection_id &&
                  getReceiptCollectionId(r) === r.raw_ocr_json.single_split_collection_id
              ) && (
                <p className="text-[11px] text-slate-500">
                  Some selected receipts have a single-receipt split. Moving them into a folder
                  keeps that split history separate; the folder splits them equally until you
                  reassign items in the receipt.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {sharedFolder && (
        <SharedFolderPanel
          collection={sharedFolder}
          receipts={receipts}
          onClose={() => setSharedFolder(null)}
        />
      )}

      {/* Detail Modal */}
      <ReceiptDetailModal
        collections={collections}
        onCollectionsChange={setCollections}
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
