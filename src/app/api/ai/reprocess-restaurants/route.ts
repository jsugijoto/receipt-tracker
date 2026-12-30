import { NextRequest, NextResponse, after } from 'next/server';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError } from '@/lib/gemini';
import { extractReceipt } from '@/lib/ocr';
import { makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';
import { isRestaurantReceipt, needsTipReprocess } from '@/lib/restaurants';
import { updateReceipt } from '@/lib/receipts';

export const maxDuration = 300;

// Re-OCR existing restaurant receipts from their stored images with the
// tip-aware parser, so tips the old OCR folded into tax get separated.
// Same shape as batch-decode: one fast enqueue, work runs server-side
// in after() (phone lock can't kill it), progress lives in the
// receipts table (raw_ocr_json.reprocessed_at / reprocess_error) and
// the client polls. User edits are preserved: vendor, date, category,
// tags, and notes are never overwritten, only amounts and line items.
const GEMINI_TIMEOUT_MS = 60000;
const BACKGROUND_BUDGET_MS = 270000;
const MAX_IMAGE_BYTES = 3_500_000;

const runningUsers = new Set<string>();

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
    ),
  ]);
}

function mimeFor(receipt: any, blobType?: string): string {
  if (blobType && /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/.test(blobType)) {
    return blobType;
  }
  const path = String(receipt.image_url || '').toLowerCase();
  if (path.endsWith('.pdf')) return 'application/pdf';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.heic')) return 'image/heic';
  if (path.endsWith('.heif')) return 'image/heif';
  return 'image/jpeg';
}

async function downloadImage(
  supabase: any,
  receipt: any,
  userId: string
): Promise<{ base64: string; mimeType: string }> {
  // Private storage path in the owner's folder only. Never fetch a
  // stored URL server-side: that would be an SSRF hole if a receipt
  // row ever carried an attacker-chosen address.
  const path = String(receipt.image_url || '');
  if (!new RegExp(`^${userId}/[A-Za-z0-9._-]+$`).test(path)) {
    throw new Error("Couldn't download stored image (unexpected path).");
  }
  const { data, error } = await supabase.storage.from('receipts').download(path);
  if (error || !data) {
    throw new Error(`Couldn't download stored image${error ? `: ${error.message}` : ''}.`);
  }
  const blob: Blob = data;
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error('Stored image is too large to reprocess.');
  }
  const base64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
  return { base64, mimeType: mimeFor(receipt, blob.type) };
}

async function reprocessReceipts(
  supabase: any,
  userId: string,
  apiKey: string,
  queue: any[],
  deadline: number
) {
  const ai = new GoogleGenAI({ apiKey });
  const processedIds: string[] = [];
  const failures: { id: string; vendor: string | null; error: string }[] = [];

  for (const receipt of queue) {
    if (Date.now() > deadline) {
      console.log('[reprocess] background budget reached, stopping; rest resume next run');
      break;
    }
    const startedAt = Date.now();
    console.log(`[reprocess] start receipt ${receipt.id} (${receipt.vendor_name || 'unknown'})`);
    try {
      const { data: oldItems } = await supabase
        .from('receipt_items')
        .select('*')
        .eq('receipt_id', receipt.id)
        .order('created_at', { ascending: true });

      const { base64, mimeType } = await downloadImage(supabase, receipt, userId);
      const parsed = await withTimeout(
        extractReceipt(ai, base64, mimeType, 'reprocess', makeUsageTracker(supabase, userId)),
        GEMINI_TIMEOUT_MS,
        'Gemini reprocess'
      );
      if (!parsed || !(Number(parsed.total_amount) > 0)) {
        throw new Error("Gemini couldn't read a total from the stored image.");
      }

      const oldRaw = receipt.raw_ocr_json || {};
      const now = new Date().toISOString();
      const updatedRaw = {
        ...oldRaw,
        ...parsed,
        // Preserve user/app state the fresh OCR doesn't know about.
        image_hash: oldRaw.image_hash ?? null,
        tags: oldRaw.tags ?? receipt.tags ?? null,
        ai_decoded: oldRaw.ai_decoded
          ? { ...oldRaw.ai_decoded, summary: parsed.summary || oldRaw.ai_decoded.summary }
          : oldRaw.ai_decoded,
        reprocessed_at: now,
        reprocess_error: null,
        reprocess_previous: {
          total_amount: receipt.total_amount,
          tax_amount: receipt.tax_amount,
          tip_amount: receipt.tip_amount ?? oldRaw.tip_amount ?? null,
          at: now,
        },
      };

      // Amounts + items update; vendor/date/category/tags/notes stay
      // exactly as the user has them.
      const { error: updateErr } = await updateReceipt(supabase, receipt.id, {
        total_amount: Number(parsed.total_amount) || 0,
        tax_amount: Number(parsed.tax_amount) || 0,
        tip_amount: Number(parsed.tip_amount) || 0,
        notes: receipt.notes || parsed.notes || parsed.summary || null,
        raw_ocr_json: updatedRaw,
      });
      if (updateErr) throw updateErr;

      // Replace line items: insert new first, then delete the old set,
      // so a failed insert never leaves the receipt itemless. Keep a
      // user/decoded item name when the price lines up with the old row.
      const newItems = Array.isArray(parsed.items) ? parsed.items : [];
      if (newItems.length > 0) {
        const payload = newItems.map((item: any, i: number) => {
          const old = (oldItems || [])[i];
          const samePrice =
            old && Math.abs(Number(old.total_price) - Number(item.total_price)) <= 0.01;
          return {
            receipt_id: receipt.id,
            item_description:
              samePrice && old.item_description ? old.item_description : item.item_description,
            quantity: Number(item.quantity) || 1,
            unit_price: item.unit_price ? Number(item.unit_price) : null,
            total_price: Number(item.total_price) || 0,
            category: item.category || old?.category || receipt.category,
          };
        });
        const { error: insertErr } = await supabase.from('receipt_items').insert(payload);
        if (insertErr) throw insertErr;
        const oldIds = (oldItems || []).map((it: any) => it.id).filter(Boolean);
        if (oldIds.length > 0) {
          await supabase.from('receipt_items').delete().in('id', oldIds);
        }
      }

      processedIds.push(receipt.id);
      console.log(
        `[reprocess] done receipt ${receipt.id} in ${Date.now() - startedAt}ms ` +
          `(total ${parsed.total_amount}, tax ${parsed.tax_amount}, tip ${parsed.tip_amount})`
      );
    } catch (err: any) {
      const friendly = /download|too large|read a total/i.test(err?.message || '')
        ? err.message
        : friendlyGeminiError(err);
      console.error(`[reprocess] failed receipt ${receipt.id}:`, err?.message || err);
      await supabase
        .from('receipts')
        .update({
          raw_ocr_json: {
            ...(receipt.raw_ocr_json || {}),
            reprocess_error: { error: friendly, at: new Date().toISOString() },
          },
        })
        .eq('id', receipt.id)
        .eq('user_id', userId);
      failures.push({ id: receipt.id, vendor: receipt.vendor_name, error: friendly });
    }
  }
  return { processedIds, failures };
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    if (!(await isAllowedUser(supabase))) {
      return NextResponse.json({ error: NOT_ALLOWED_MESSAGE }, { status: 403 });
    }
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: 'Server configuration error: GEMINI_API_KEY is not set.' },
        { status: 500 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const { force = false } = body;
    const receiptIds = Array.isArray(body.receiptIds) ? body.receiptIds.slice(0, 1000) : body.receiptIds;

    const { data: receipts, error: fetchErr } = await supabase
      .from('receipts')
      .select('*')
      .eq('user_id', user.id)
      .order('transaction_date', { ascending: false })
      .limit(1000);
    if (fetchErr) throw fetchErr;

    const all = receipts || [];
    // Explicit ids are the user's selection from the dining list;
    // no ids means every restaurant receipt. Either way a stored
    // image is required, and receipts that don't need it (already
    // reprocessed, or scanned tip-aware at upload) are skipped
    // unless force (re-run all) is set.
    const selected =
      Array.isArray(receiptIds) && receiptIds.length > 0
        ? all.filter((r: any) => receiptIds.includes(r.id))
        : all.filter((r: any) => isRestaurantReceipt(r));
    const queue = selected.filter(
      (r: any) => r.image_url && (force || needsTipReprocess(r))
    );
    const skippedNoImage = selected.filter((r: any) => !r.image_url).length;
    const skippedDone = selected.length - queue.length - skippedNoImage;

    if (queue.length === 0) {
      return NextResponse.json({
        success: true,
        queued: false,
        total: 0,
        skippedDone,
        skippedNoImage,
        message:
          skippedNoImage > 0 && skippedDone === 0
            ? 'Those receipts have no stored image to reprocess from.'
            : 'All selected restaurant receipts are already reprocessed.',
      });
    }

    if (runningUsers.has(user.id)) {
      return NextResponse.json(
        { success: true, queued: true, alreadyRunning: true, total: queue.length },
        { status: 202 }
      );
    }
    runningUsers.add(user.id);
    const userId = user.id;
    after(async () => {
      try {
        const result = await reprocessReceipts(
          supabase,
          userId,
          apiKey,
          queue,
          Date.now() + BACKGROUND_BUDGET_MS
        );
        console.log(
          `[reprocess] background run done: ${result.processedIds.length}/${queue.length} reprocessed, ${result.failures.length} failed`
        );
      } catch (err) {
        console.error('[reprocess] background run crashed:', err);
      } finally {
        runningUsers.delete(userId);
      }
    });

    return NextResponse.json(
      {
        success: true,
        queued: true,
        total: queue.length,
        skippedDone,
        skippedNoImage,
        startedAt: new Date().toISOString(),
      },
      { status: 202 }
    );
  } catch (error: any) {
    console.error('Reprocess Restaurants Error:', error);
    return NextResponse.json(
      { error: error?.message || 'Failed to reprocess restaurant receipts.' },
      { status: 500 }
    );
  }
}
