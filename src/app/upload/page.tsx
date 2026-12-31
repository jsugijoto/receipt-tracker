'use client';

import { useState, useRef, useEffect } from 'react';
import { postJson } from '@/lib/api';
import { useRouter } from 'next/navigation';
import imageCompression from 'browser-image-compression';
import { createClient } from '@/lib/supabase/client';
import { OCRParsedResult } from '@/lib/types';
import { insertReceipt } from '@/lib/receipts';
import { findDuplicates, hashFile, type DuplicateMatch } from '@/lib/duplicates';
import type { Receipt } from '@/lib/types';
import TagInput from '@/components/TagInput';
import CollectionPicker from '@/components/CollectionPicker';
import { fetchCollections, type Collection } from '@/lib/collections';
import { listSavedAccounts } from '@/lib/accounts';
import {
  Camera,
  Upload,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Trash2,
  ArrowRight,
  Plus,
  Calendar,
  Building,
  DollarSign,
  Tag,
  FileText,
  Clipboard,
  Mail,
} from 'lucide-react';

export default function UploadPage() {
  const router = useRouter();
  const supabase = createClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  // States
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [originalSize, setOriginalSize] = useState<number | null>(null);
  const [compressedSize, setCompressedSize] = useState<number | null>(null);

  // Processing state
  const [processingStage, setProcessingStage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Extracted Result (Editable by user before saving)
  const [parsedData, setParsedData] = useState<OCRParsedResult | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [collectionId, setCollectionId] = useState<string | null>(null);

  useEffect(() => {
    fetchCollections(supabase).then(setCollections);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [isClarifyingItems, setIsClarifyingItems] = useState(false);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [existingReceipts, setExistingReceipts] = useState<Receipt[]>([]);
  const [imageHash, setImageHash] = useState<string | null>(null);
  const [duplicateAck, setDuplicateAck] = useState(false);
  const [emailText, setEmailText] = useState('');
  const [emailSource, setEmailSource] = useState<any>(null);
  const [activeAccountLabel, setActiveAccountLabel] = useState<string | null>(null);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      const acct = listSavedAccounts().find((a) => a.userId === data.user?.id);
      setActiveAccountLabel(acct?.label || null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Core file processor (handles compression, preview, and OCR trigger)
  const processFile = async (file: File) => {
    setErrorMessage(null);
    setParsedData(null);
    setAiSummary(null);
    setOriginalSize(file.size);
    setDuplicateAck(false);
    setEmailSource(null);
    hashFile(file).then(setImageHash);

    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

    try {
      if (isPdf) {
        setProcessingStage('Reading PDF receipt with Gemini Flash AI...');
        setSelectedFile(file);
        setCompressedSize(file.size);
        setImagePreviewUrl(null);
        await processFileWithOCR(file, 'application/pdf');
      } else {
        setProcessingStage('Compressing image for fast upload...');

        // Auto-compress image in browser (reduces 4-8 MB camera photo down to ~150-250 KB)
        const options = {
          maxSizeMB: 0.35, // Target max size 350 KB
          maxWidthOrHeight: 1600, // Perfect crisp resolution for Gemini OCR
          useWebWorker: false,
          fileType: 'image/jpeg',
        };

        let compressed: File;
        try {
          compressed = await imageCompression(file, options);
        } catch {
          // HEIC or worker/canvas failures on mobile: send original if small enough
          if (file.size > 3 * 1024 * 1024) {
            throw new Error('Could not process this photo on your device. Try taking the photo again or choosing a JPEG.');
          }
          compressed = file;
        }
        setCompressedSize(compressed.size);
        setSelectedFile(compressed);

        // Create preview
        const previewUrl = URL.createObjectURL(compressed);
        setImagePreviewUrl(previewUrl);

        // Trigger OCR automatically
        await processFileWithOCR(compressed, compressed.type || 'image/jpeg');
      }
    } catch (err: any) {
      console.error(err);
      setErrorMessage('Failed to process file: ' + err.message);
      setProcessingStage(null);
    }
  };

  // Handle file selection from input
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      await processFile(file);
    }
  };

  // Global Clipboard Paste Listener (⌘V / Ctrl+V anywhere on the page)
  useEffect(() => {
    const handlePaste = async (e: ClipboardEvent) => {
      // Don't intercept if user is typing in an input field or text area
      const activeElement = document.activeElement;
      const isInput =
        activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement ||
        activeElement?.getAttribute('contenteditable') === 'true';

      if (isInput) return;

      const items = e.clipboardData?.items;
      if (!items) return;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            const pastedFile = new File([blob], `pasted_receipt_${Date.now()}.png`, {
              type: blob.type,
            });
            await processFile(pastedFile);
            break;
          }
        }
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, []);

  // Drag and Drop handlers
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) {
      await processFile(file);
    }
  };

  // Run Gemini Flash OCR (Images and PDFs)
  const processFileWithOCR = async (file: File, mimeType: string) => {
    try {
      setProcessingStage('Analyzing document with Gemini Flash AI...');

      // Convert file to base64
      const base64Data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

      // Call Next.js /api/ocr route
      const { res: response, json: result } = await postJson('/api/ocr', {
          imageBase64: base64Data,
          mimeType: mimeType || file.type || 'image/jpeg',
        });

      if (!response.ok || !result.success) {
        if (response.status === 401) {
          router.push('/login');
          return;
        }
        throw new Error(result.error || 'Failed to extract receipt data.');
      }

      setParsedData(result.data);
      supabase
        .from('receipts')
        .select('*')
        .order('transaction_date', { ascending: false })
        .limit(500)
        .then(({ data }) => setExistingReceipts((data as Receipt[]) || []));
      if (result.data?.summary) {
        setAiSummary(result.data.summary);
      }
      setProcessingStage(null);
    } catch (err: any) {
      setErrorMessage(err.message || 'OCR processing failed.');
      setProcessingStage(null);
    }
  };


  // Email import: .eml/.msg file or pasted email text. Server parses
  // deterministically first, Gemini only if total/vendor missing.
  const runEmailImport = async (payload: any, hashSource: File | string) => {
    setErrorMessage(null);
    setParsedData(null);
    setAiSummary(null);
    setDuplicateAck(false);
    setProcessingStage('Reading email receipt...');
    try {
      if (typeof hashSource === 'string') {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(hashSource));
        setImageHash([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''));
      } else {
        hashFile(hashSource).then(setImageHash);
      }
      const { res: response, json: result } = await postJson('/api/ai/email-import', payload);
      if (!response.ok || !result.success) {
        if (response.status === 401) { router.push('/login'); return; }
        throw new Error(result.error || 'Failed to import email.');
      }
      setParsedData(result.data);
      setEmailSource({ ...result.source, method: result.method });
      if (result.warning) setErrorMessage(result.warning);
      if (result.data?.summary) setAiSummary(result.data.summary);
      if (result.attachment?.base64) {
        const bytes = Uint8Array.from(atob(result.attachment.base64), (c) => c.charCodeAt(0));
        const attFile = new File([bytes], result.attachment.name || 'email-receipt.pdf', { type: result.attachment.mimeType });
        setSelectedFile(attFile);
        setOriginalSize(attFile.size);
        setCompressedSize(attFile.size);
        setImagePreviewUrl(result.attachment.mimeType.startsWith('image/') ? URL.createObjectURL(attFile) : null);
      } else {
        setSelectedFile(null);
        setImagePreviewUrl(null);
      }
      supabase.from('receipts').select('*').order('transaction_date', { ascending: false }).limit(500)
        .then(({ data }) => setExistingReceipts((data as Receipt[]) || []));
    } catch (err: any) {
      setErrorMessage(err.message || 'Email import failed.');
    } finally {
      setProcessingStage(null);
    }
  };

  const handleEmailFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) { setErrorMessage('Email file is too large (under 3 MB).'); return; }
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    await runEmailImport({ kind: 'file', filename: file.name, fileBase64: base64 }, file);
  };

  // Run AI item decoding to expand cryptic register descriptions
  const handleClarifyItems = async () => {
    if (!parsedData || !parsedData.items || parsedData.items.length === 0) return;
    setIsClarifyingItems(true);
    setErrorMessage(null);
    try {
      const { res: res, json: json } = await postJson('/api/ai/decode-items', {
          vendor_name: parsedData.vendor_name,
          category: parsedData.category,
          items: parsedData.items.map((it) => ({
            item_description: (it as any).raw_description || it.item_description,
            quantity: it.quantity,
            total_price: it.total_price,
            category: it.category,
          })),
        });
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Failed to clarify items');
      }

      const decoded = json.data;
      if (Array.isArray(decoded.decoded_items)) {
        const updated = parsedData.items.map((it, idx) => {
          const dec = decoded.decoded_items[idx];
          return {
            ...it,
            item_description: dec?.clarified_name || it.item_description,
            category: dec?.sub_category || it.category,
          };
        });

        setParsedData({
          ...parsedData,
          items: updated,
          notes: parsedData.notes || decoded.summary,
          ai_decoded: decoded,
        } as any);
        setAiSummary(decoded.summary);
      }
    } catch (err: any) {
      setErrorMessage('AI item clarification failed: ' + err.message);
    } finally {
      setIsClarifyingItems(false);
    }
  };

  // Helper to update item fields and auto-recalculate totals
  const updateItemField = (
    index: number,
    field: 'item_description' | 'quantity' | 'total_price',
    value: string
  ) => {
    if (!parsedData) return;
    const newItems = [...parsedData.items];
    const item = { ...newItems[index] };

    if (field === 'quantity') {
      const qty = parseFloat(value) || 1;
      const unit = item.unit_price || (item.total_price && item.quantity ? item.total_price / item.quantity : 0);
      item.quantity = qty;
      if (unit > 0) {
        item.unit_price = unit;
        item.total_price = Number((qty * unit).toFixed(2));
      }
    } else if (field === 'total_price') {
      const total = parseFloat(value) || 0;
      item.total_price = total;
      if (item.quantity > 0) {
        item.unit_price = Number((total / item.quantity).toFixed(2));
      }
    } else {
      item.item_description = value;
    }

    newItems[index] = item;

    // Recalculate receipt total (sum of items + tax + tip)
    const newItemsSum = newItems.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0);
    const tax = Number(parsedData.tax_amount) || 0;
    const tip = Number(parsedData.tip_amount) || 0;

    setParsedData({
      ...parsedData,
      items: newItems,
      total_amount: Number((newItemsSum + tax + tip).toFixed(2)),
    });
  };

  const addItem = () => {
    if (!parsedData) return;
    const newItems = [
      ...parsedData.items,
      { item_description: 'New Item', quantity: 1, total_price: 0 },
    ];
    setParsedData({ ...parsedData, items: newItems });
  };

  const removeItem = (index: number) => {
    if (!parsedData) return;
    const newItems = parsedData.items.filter((_, i) => i !== index);
    const newItemsSum = newItems.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0);
    const tax = Number(parsedData.tax_amount) || 0;
    const tip = Number(parsedData.tip_amount) || 0;
    setParsedData({
      ...parsedData,
      items: newItems,
      total_amount: Number((newItemsSum + tax + tip).toFixed(2)),
    });
  };

  const duplicateMatches: DuplicateMatch[] = parsedData
    ? findDuplicates(
        {
          vendor_name: parsedData.vendor_name,
          transaction_date: parsedData.transaction_date,
          total_amount: Number(parsedData.total_amount) || 0,
          image_hash: imageHash,
        },
        existingReceipts
      )
    : [];

  // Save parsed receipt and line items to Supabase
  const handleSaveReceipt = async (saveAnyway = false) => {
    if (duplicateMatches.length > 0 && !duplicateAck && !saveAnyway) {
      setErrorMessage('This looks like a duplicate of a receipt you already saved. Review it below, then tap Save anyway if it is a separate purchase.');
      return;
    }
    if (!parsedData) return;
    setIsSaving(true);
    setErrorMessage(null);

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        router.push('/login');
        return;
      }

      // Email imports may have no document; save data-only then.
      let fileName: string | null = null;
      if (selectedFile) {
        const isPdf = selectedFile.type === 'application/pdf' || selectedFile.name.toLowerCase().endsWith('.pdf');
        const fileExt = isPdf ? 'pdf' : 'jpg';
        fileName = `${user.id}/${Date.now()}_receipt.${fileExt}`;
        const { error: uploadError } = await supabase.storage
          .from('receipts')
          .upload(fileName, selectedFile, {
            contentType: isPdf ? 'application/pdf' : (selectedFile.type || 'image/jpeg'),
            upsert: false,
          });
        if (uploadError) {
          console.warn('Image upload error:', uploadError.message);
          fileName = null;
        }
      }

      // 2. Insert into receipts table
      const { data: receiptRow, error: receiptError } = await insertReceipt(supabase, {
          user_id: user.id,
          vendor_name: parsedData.vendor_name || 'Unknown Vendor',
          transaction_date: parsedData.transaction_date || new Date().toISOString().split('T')[0],
          total_amount: Number(parsedData.total_amount) || 0,
          tax_amount: Number(parsedData.tax_amount) || 0,
          tip_amount: Number(parsedData.tip_amount) || 0,
          category: parsedData.category || 'General',
          notes: parsedData.notes || null,
          tags: tags.length > 0 ? tags : null,
          collection_id: collectionId,
          paid_by: collectionId ? user.id : null,
          paid_by_email: collectionId ? user.email : null,
          image_url: fileName,
          // New uploads are scanned tip-aware, mark them so the
          // reprocess banner never asks to redo them.
          raw_ocr_json: {
            ...parsedData,
            image_hash: imageHash,
            ...(emailSource ? { email_source: emailSource } : {}),
            tip_aware: true,
            tip_aware_at: new Date().toISOString(),
            // Auto-decoded at OCR time (or via Clarify): stamp it so
            // Decode All doesn't redo this receipt. No marker when
            // decode failed, backfill will catch it.
            ...((parsedData as any).ai_decoded
              ? { ai_decoded_at: new Date().toISOString() }
              : {}),
          },
        });

      if (receiptError) throw receiptError;

      // 3. Insert line items if any were extracted
      if (parsedData.items && parsedData.items.length > 0) {
        const lineItemsPayload = parsedData.items.map((item) => ({
          receipt_id: receiptRow.id,
          item_description: item.item_description,
          quantity: Number(item.quantity) || 1,
          unit_price: item.unit_price ? Number(item.unit_price) : null,
          total_price: Number(item.total_price) || 0,
          category: item.category || parsedData.category,
        }));

        const { error: itemsError } = await supabase
          .from('receipt_items')
          .insert(lineItemsPayload);

        if (itemsError) throw itemsError;
      }

      // Redirect back to dashboard
      router.push('/');
      router.refresh();
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to save receipt to database.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="max-w-2xl mx-auto pb-8 sm:pb-16">
      {/* Page Title */}
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-slate-900 font-mono tabular-nums">Snap & Process Receipt</h1>
        <p className="text-sm text-slate-500 mt-1">
          Take a photo or upload an image. Gemini Flash will extract the items, vendor, and total instantly.
        </p>
      </div>

      {/* Native File Inputs (using sr-only so mobile Safari and Android can trigger them reliably) */}
      <input
        id="receipt-camera-input"
        type="file"
        onChange={handleFileChange}
        accept="image/*"
        capture="environment"
        className="sr-only"
      />
      <input
        id="receipt-file-input"
        type="file"
        onChange={handleFileChange}
        accept="image/*,application/pdf,.pdf"
        className="sr-only"
      />

      {/* Upload / Camera Box with Drag & Drop and Paste Support */}
      {!parsedData && !processingStage && (
        <div
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          className="p-6 sm:p-12 bg-white rounded-3xl border-2 border-dashed border-slate-300 hover:border-emerald-400 text-center shadow-sm transition"
        >
          <label
            htmlFor="receipt-file-input"
            className="cursor-pointer block group"
          >
            <div className="w-16 h-16 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto mb-4 group-hover:scale-110 transition shadow-inner">
              <Camera className="w-8 h-8" />
            </div>
            <h3 className="text-lg font-bold text-slate-900">Take Photo or Upload Receipt / PDF</h3>
            <p className="text-xs text-slate-500 mt-1.5 max-w-sm mx-auto">
              Supports photos (JPEG, PNG) and PDF documents. Gemini Flash extracts the items and total in ~1s.
            </p>
          </label>

          {/* Dual Action Buttons for Mobile */}
          <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
            <label
              htmlFor="receipt-camera-input"
              className="w-full sm:w-auto cursor-pointer inline-flex items-center justify-center gap-2 px-6 py-3 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-xl shadow-md transition active:scale-95"
            >
              <Camera className="w-4 h-4" />
              <span>Take Photo (Camera)</span>
            </label>

            <label
              htmlFor="receipt-file-input"
              className="w-full sm:w-auto cursor-pointer inline-flex items-center justify-center gap-2 px-6 py-3 bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-semibold rounded-xl border border-slate-200 transition active:scale-95"
            >
              <Upload className="w-4 h-4" />
              <span>Photo Library / PDF</span>
            </label>
          </div>

          {/* Paste Screenshot Shortcut Hint */}
          <div className="mt-6 pt-4 border-t border-slate-100 hidden sm:flex items-center justify-center gap-2 text-xs text-slate-400">
            <Clipboard className="w-3.5 h-3.5" />
            <span>
              Tip: Press{' '}
              <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600 font-mono text-[11px]">
                ⌘V
              </kbd>{' '}
              /{' '}
              <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600 font-mono text-[11px]">
                Ctrl+V
              </kbd>{' '}
              to paste screenshots directly, or drag & drop files here
            </span>
          </div>
        </div>
      )}


      {/* Email import */}
      {!parsedData && !processingStage && (
        <div className="mt-4 p-5 bg-white rounded-3xl border border-slate-200 shadow-sm">
          <h3 className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <Mail className="w-4 h-4 text-emerald-700" /> Import from email
          </h3>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            Upload a saved email (.eml or .msg, PDF/image attachments included) or paste the
            email text. Saves to your active account{activeAccountLabel ? ` (${activeAccountLabel})` : ''};
            switch accounts in the header first for business receipts. In Gmail: open the email,
            three dots, Download message. In Apple Mail: drag the email to Files, or copy its text.
          </p>
          <input id="email-file-input" type="file" accept=".eml,.msg,message/rfc822" className="sr-only" onChange={handleEmailFile} />
          <label htmlFor="email-file-input" className="mt-3 w-full sm:w-auto cursor-pointer inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-semibold rounded-xl border border-slate-200 transition active:scale-95">
            <Upload className="w-4 h-4" /> <span>Upload .eml / .msg</span>
          </label>
          <textarea
            value={emailText}
            onChange={(e) => setEmailText(e.target.value)}
            rows={4}
            placeholder="Or paste the receipt email text here..."
            className="mt-3 w-full px-3 py-2 text-base sm:text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
          />
          <button
            type="button"
            disabled={emailText.trim().length < 20}
            onClick={() => runEmailImport({ kind: 'text', text: emailText }, emailText)}
            className="mt-2 w-full sm:w-auto px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-xl shadow transition disabled:opacity-50"
          >
            Import pasted email
          </button>
        </div>
      )}

      {/* Processing Animation */}
      {processingStage && (
        <div className="p-12 bg-white rounded-3xl border border-slate-200 shadow-sm text-center">
          <div className="relative inline-flex items-center justify-center mb-6">
            <div className="w-16 h-16 rounded-2xl bg-emerald-600 text-white flex items-center justify-center animate-pulse">
              <Sparkles className="w-8 h-8" />
            </div>
            <Loader2 className="w-20 h-20 text-emerald-500 animate-spin absolute -inset-2" />
          </div>
          <h3 className="text-lg font-bold text-slate-900 mb-1">{processingStage}</h3>
          <p className="text-xs text-slate-500">Gemini 2.5 Flash is reading itemized lines and totals...</p>

          {originalSize && compressedSize && (
            <div className="mt-6 inline-block px-3 py-1.5 rounded-lg bg-slate-100 text-xs text-slate-600 font-medium">
              Compressed {(originalSize / 1024 / 1024).toFixed(1)} MB ➔{' '}
              {(compressedSize / 1024).toFixed(0)} KB (
              {Math.round((1 - compressedSize / originalSize) * 100)}% saved)
            </div>
          )}
        </div>
      )}

      {/* Error Banner */}
      {errorMessage && (
        <div className="mt-4 p-4 bg-rose-50 border border-rose-200 rounded-2xl text-rose-700 text-sm flex items-start gap-3">
          <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Error Processing Receipt</p>
            <p className="text-xs mt-0.5">{errorMessage}</p>
          </div>
        </div>
      )}

      {/* Parsed Result & Review Screen */}
      {parsedData && (
        <div className="space-y-6 animate-fade-in">
          {/* Success Banner */}
          <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center justify-between">
            <div className="flex items-center gap-3 text-emerald-800">
              <CheckCircle2 className="w-5 h-5 flex-shrink-0" />
              <div>
                <p className="text-sm font-bold">Extraction Complete!</p>
                <p className="text-xs text-emerald-600">Review and tweak the parsed details below before saving.</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setParsedData(null);
                setSelectedFile(null);
                setImagePreviewUrl(null);
              }}
              className="text-xs font-semibold text-emerald-700 hover:text-emerald-900 underline"
            >
              Re-scan
            </button>
          </div>

          {emailSource && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-2xl text-xs text-slate-600">
              <span className="font-bold text-slate-800">From email</span>
              {emailSource.subject ? `: ${emailSource.subject}` : ''}
              {emailSource.from ? ` · ${emailSource.from}` : ''}
              {emailSource.attachment_names?.length ? ` · attachments: ${emailSource.attachment_names.join(', ')}` : ''}
              {activeAccountLabel ? ` · saving to ${activeAccountLabel}` : ''}
            </div>
          )}

          {/* Receipt File Preview (Image or PDF) */}
          {selectedFile && (
            <div className="p-4 bg-white rounded-2xl border border-slate-200 flex items-center gap-4">
              {imagePreviewUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={imagePreviewUrl}
                  alt="Receipt Preview"
                  className="w-16 h-20 object-cover rounded-lg border border-slate-200 shadow-sm"
                />
              ) : (
                <div className="w-16 h-20 rounded-lg bg-rose-50 border border-rose-200 flex flex-col items-center justify-center text-rose-600 shadow-sm flex-shrink-0">
                  <FileText className="w-8 h-8" />
                  <span className="text-[10px] font-bold mt-1">PDF</span>
                </div>
              )}
              <div className="text-xs text-slate-500 space-y-1 min-w-0">
                <p className="font-medium text-slate-800 truncate">
                  {selectedFile.name || 'Receipt Document'}
                </p>
                {originalSize && compressedSize && (
                  <p>
                    {selectedFile.type === 'application/pdf'
                      ? `${(originalSize / 1024).toFixed(0)} KB PDF document`
                      : `${(originalSize / 1024 / 1024).toFixed(1)} MB ➔ ${(compressedSize / 1024).toFixed(0)} KB (${Math.round((1 - compressedSize / originalSize) * 100)}% smaller)`}
                  </p>
                )}
                <p className="text-emerald-600 font-medium">Ready for cloud storage</p>
              </div>
            </div>
          )}

          {/* Primary Receipt Fields */}
          <div className="p-6 bg-white rounded-2xl border border-slate-200 shadow-sm space-y-4">
            <h3 className="font-bold text-slate-900 text-sm border-b border-slate-100 pb-2">
              Receipt Overview
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Vendor / Store
                </label>
                <div className="relative">
                  <Building className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <input
                    type="text"
                    value={parsedData.vendor_name}
                    onChange={(e) =>
                      setParsedData({ ...parsedData, vendor_name: e.target.value })
                    }
                    className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Transaction Date
                </label>
                <div className="relative">
                  <Calendar className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <input
                    type="date"
                    value={parsedData.transaction_date}
                    onChange={(e) =>
                      setParsedData({ ...parsedData, transaction_date: e.target.value })
                    }
                    className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Total Amount ($)
                </label>
                <div className="relative">
                  <DollarSign className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={parsedData.total_amount}
                    onChange={(e) =>
                      setParsedData({
                        ...parsedData,
                        total_amount: parseFloat(e.target.value) || 0,
                      })
                    }
                    className="w-full pl-9 pr-3 py-2 text-sm font-bold text-emerald-600 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Tax Amount ($)
                </label>
                <div className="relative">
                  <DollarSign className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={parsedData.tax_amount ?? ''}
                    onChange={(e) => {
                      const newTax = parseFloat(e.target.value) || 0;
                      const itemsSubtotal = parsedData.items.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0);
                      setParsedData({
                        ...parsedData,
                        tax_amount: newTax,
                        total_amount: Number((itemsSubtotal + newTax + (Number(parsedData.tip_amount) || 0)).toFixed(2)),
                      });
                    }}
                    placeholder="0.00"
                    className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Tip / Gratuity ($){parsedData.tip_inferred ? ' (inferred)' : ''}
                </label>
                <div className="relative">
                  <DollarSign className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={parsedData.tip_amount ?? ''}
                    onChange={(e) => {
                      const newTip = parseFloat(e.target.value) || 0;
                      const itemsSubtotal = parsedData.items.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0);
                      setParsedData({
                        ...parsedData,
                        tip_amount: newTip,
                        tip_inferred: false,
                        total_amount: Number((itemsSubtotal + (Number(parsedData.tax_amount) || 0) + newTip).toFixed(2)),
                      });
                    }}
                    placeholder="0.00"
                    className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Category
                </label>
                <div className="relative">
                  <Tag className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <select
                    value={parsedData.category}
                    onChange={(e) =>
                      setParsedData({ ...parsedData, category: e.target.value })
                    }
                    className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                  >
                    <option value="Groceries">Groceries</option>
                    <option value="Dining">Dining / Food</option>
                    <option value="Transportation">Transportation / Gas</option>
                    <option value="Home & Hardware">Home & Hardware</option>
                    <option value="Electronics">Electronics</option>
                    <option value="Healthcare">Healthcare</option>
                    <option value="Entertainment">Entertainment</option>
                    <option value="Utilities">Utilities</option>
                    <option value="General">General / Other</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Folder / Collection
                </label>
                <CollectionPicker
                  collections={collections}
                  value={collectionId}
                  onChange={setCollectionId}
                  onCollectionsChange={setCollections}
                />
                <p className="text-[11px] text-slate-400 mt-1">One folder per receipt, e.g. a Japan trip. Tags below stay flexible.</p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1">
                  Custom Tags
                </label>
                <TagInput
                  tags={tags}
                  onChange={setTags}
                  placeholder="e.g. work, reimbursable, costco-run..."
                />
                <p className="text-[11px] text-slate-400 mt-1">Press Enter or comma to add. Used in Analytics.</p>
              </div>
            </div>
          </div>

          {/* Line Items Table & Editor */}
          <div className="p-6 bg-white rounded-2xl border border-slate-200 shadow-sm space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-2">
              <h3 className="font-bold text-slate-900 text-sm">
                Itemized Lines ({parsedData.items.length})
              </h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleClarifyItems}
                  disabled={isClarifyingItems || parsedData.items.length === 0}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-purple-700 hover:text-purple-800 bg-purple-50 hover:bg-purple-100 px-2.5 py-1 rounded-lg border border-purple-200 transition disabled:opacity-50"
                  title="Expand cryptic abbreviations into clear product names"
                >
                  {isClarifyingItems ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-purple-600" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-purple-600" />
                  )}
                  <span>{isClarifyingItems ? 'Clarifying...' : '✨ AI Clarify Names'}</span>
                </button>
                <button
                  type="button"
                  onClick={addItem}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 hover:text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-2.5 py-1 rounded-lg border border-emerald-200 transition"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Item
                </button>
              </div>
            </div>

            {aiSummary && (
              <div className="p-3.5 bg-gradient-to-br from-purple-50 via-indigo-50/40 to-slate-50 border border-purple-200/80 rounded-xl flex items-start gap-2.5 text-xs text-purple-950 shadow-2xs">
                <Sparkles className="w-4 h-4 text-purple-600 flex-shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-purple-900 uppercase tracking-wider text-[10px] block">
                    AI Purchase Summary
                  </span>
                  <p className="mt-0.5 text-slate-700 leading-relaxed">{aiSummary}</p>
                </div>
              </div>
            )}

            <div className="space-y-2">
              {parsedData.items.map((item, index) => (
                <div
                  key={index}
                  className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200/70"
                >
                  <input
                    type="text"
                    value={item.item_description}
                    onChange={(e) => updateItemField(index, 'item_description', e.target.value)}
                    placeholder="Description"
                    className="flex-1 min-w-0 bg-transparent text-xs sm:text-sm font-medium focus:outline-none"
                  />

                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <span className="text-xs text-slate-400">Qty</span>
                    <input
                      type="number"
                    inputMode="decimal"
                      step="1"
                      min="1"
                      value={item.quantity}
                      onChange={(e) => updateItemField(index, 'quantity', e.target.value)}
                      className="w-12 px-1.5 py-1 text-xs text-center bg-white border border-slate-200 rounded-lg focus:outline-none"
                    />
                  </div>

                  <div className="flex items-center gap-1 flex-shrink-0">
                    <span className="text-xs text-slate-400">$</span>
                    <input
                      type="number"
                    inputMode="decimal"
                      step="0.01"
                      value={item.total_price}
                      onChange={(e) => updateItemField(index, 'total_price', e.target.value)}
                      className="w-20 px-1.5 py-1 text-xs text-right font-semibold bg-white border border-slate-200 rounded-lg focus:outline-none"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => removeItem(index)}
                    className="p-1 text-slate-400 hover:text-rose-600 rounded transition"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>

            {/* Live Subtotal & Sync Total Row */}
            <div className="pt-3 border-t border-slate-200/80 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-xs sm:text-sm">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-600">
                  Items Subtotal:
                </span>
                <span className="font-bold text-slate-900 text-base">
                  ${parsedData.items.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0).toFixed(2)}
                </span>
                {parsedData.tax_amount ? (
                  <span className="text-xs text-slate-400">
                    (+ ${Number(parsedData.tax_amount).toFixed(2)} tax)
                  </span>
                ) : null}
                {parsedData.tip_amount ? (
                  <span className="text-xs text-slate-400">
                    (+ ${Number(parsedData.tip_amount).toFixed(2)} tip)
                  </span>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => {
                  const subtotal = parsedData.items.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0);
                  const tax = Number(parsedData.tax_amount) || 0;
                  const tip = Number(parsedData.tip_amount) || 0;
                  setParsedData({
                    ...parsedData,
                    total_amount: Number((subtotal + tax + tip).toFixed(2)),
                  });
                }}
                className="text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-3 py-1 rounded-lg border border-emerald-200 transition"
              >
                Sync Total to Items ($
                {(
                  parsedData.items.reduce((acc, it) => acc + (Number(it.total_price) || 0), 0) +
                  (Number(parsedData.tax_amount) || 0) +
                  (Number(parsedData.tip_amount) || 0)
                ).toFixed(2)}
                )
              </button>
            </div>
          </div>

          {duplicateMatches.length > 0 && (
            <div className="p-4 bg-amber-50 border border-amber-300 rounded-2xl text-sm">
              <p className="font-bold text-amber-800 flex items-center gap-2">
                <AlertCircle className="w-4 h-4" /> Possible duplicate
              </p>
              <p className="text-amber-700 mt-1">
                This matches {duplicateMatches.length === 1 ? 'a receipt' : `${duplicateMatches.length} receipts`} you already saved:
              </p>
              <ul className="mt-2 space-y-1.5">
                {duplicateMatches.slice(0, 3).map(({ receipt, reason }) => (
                  <li key={receipt.id} className="flex items-center justify-between gap-3 bg-white/70 rounded-xl px-3 py-2 border border-amber-200">
                    <span className="min-w-0">
                      <span className="font-semibold text-slate-900 block truncate">{receipt.vendor_name}</span>
                      <span className="text-xs text-slate-500">{reason}</span>
                    </span>
                    <span className="text-right flex-shrink-0">
                      <span className="font-mono tabular-nums font-bold text-slate-900 block">${Number(receipt.total_amount).toFixed(2)}</span>
                      <span className="text-xs text-slate-500 font-mono">{receipt.transaction_date}</span>
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex gap-2 mt-3">
                <button
                  type="button"
                  onClick={() => { setDuplicateAck(true); handleSaveReceipt(true); }}
                  disabled={isSaving}
                  className="flex-1 min-h-11 px-4 py-2.5 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-xl transition disabled:opacity-60"
                >
                  Save anyway
                </button>
                <button
                  type="button"
                  onClick={() => router.push('/')}
                  className="flex-1 min-h-11 px-4 py-2.5 bg-white border border-amber-300 text-amber-800 font-semibold rounded-xl transition"
                >
                  Discard, it is a duplicate
                </button>
              </div>
            </div>
          )}

          {/* Confirm & Save Button */}
          <button
            type="button"
            onClick={() => handleSaveReceipt()}
            disabled={isSaving}
            className="w-full py-3.5 px-6 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-2xl shadow-lg transition flex items-center justify-center gap-2 text-base disabled:opacity-60"
          >
            {isSaving ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>Saving to Database...</span>
              </>
            ) : (
              <>
                <span>Confirm & Save Receipt</span>
                <ArrowRight className="w-5 h-5" />
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
