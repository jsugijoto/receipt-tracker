import { NextRequest, NextResponse, after } from 'next/server';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError } from '@/lib/gemini';
import { makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';
import { decodeItemsWithAi } from '@/lib/decode';
import { receiptNeedsDecode } from '@/lib/decodeDetect';

export const maxDuration = 300;

// Decode runs server-side in the background (see async mode below):
// iOS Safari suspends JS and in-flight fetches when the phone locks or
// the app is backgrounded, so a client-driven loop dies the moment the
// screen turns off. The client now just enqueues and polls; progress
// lives in the receipts table itself (raw_ocr_json.ai_decoded), so no
// job table is needed and locking the phone changes nothing.
// Sync mode (no async flag) still caps at a few receipts per request.
const MAX_PER_REQUEST = 3;
const GEMINI_TIMEOUT_MS = 45000;
// Stay inside the function limit; leftovers stay undecoded and the
// next Decode All tap resumes where this run stopped.
const BACKGROUND_BUDGET_MS = 270000;

// Best-effort guard against double-taps starting two runs for one user
// on the same instance. Cross-instance duplicates are harmless: both
// write the same decoded result, last write wins.
const runningUsers = new Set<string>();

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
    ),
  ]);
}


async function decodeReceipts(
  supabase: any,
  userId: string,
  apiKey: string,
  toProcess: any[],
  deadline: number,
  runId?: string
) {
// Decode receipts sequentially (rate limits, clean updates), stopping
// at the deadline so a background run ends before the function does.
const ai = new GoogleGenAI({ apiKey });
let totalItemsUpdated = 0;
const processedIds: string[] = [];
const failures: { id: string; vendor: string | null; error: string }[] = [];

// Process receipts sequentially to avoid rate limits and ensure clean updates
for (const receipt of toProcess) {
  if (Date.now() > deadline) {
    console.log('[batch-decode] background budget reached, stopping; rest resume next run');
    break;
  }
  const startedAt = Date.now();
  console.log(`[batch-decode] start receipt ${receipt.id} (${receipt.vendor_name || 'unknown'})`);
  const { data: items, error: itemsErr } = await supabase
    .from('receipt_items')
    .select('*')
    .eq('receipt_id', receipt.id)
    .order('created_at', { ascending: true });

  if (itemsErr) {
    failures.push({ id: receipt.id, vendor: receipt.vendor_name, error: itemsErr.message });
    continue;
  }
  if (!items || items.length === 0) {
    // Nothing to decode; mark it so it stops showing as undecoded
    await supabase
      .from('receipts')
      .update({
        raw_ocr_json: {
          ...(receipt.raw_ocr_json || {}),
          ai_decoded: { summary: '', key_highlights: [], decoded_items: [] },
          ai_decoded_at: new Date().toISOString(),
          ai_decode_run: runId || null,
        },
      })
      .eq('id', receipt.id)
      .eq('user_id', userId);
    processedIds.push(receipt.id);
    continue;
  }

  // Preserve the original register code across re-decodes: item rows
  // were overwritten with clarified names last time, so the true
  // original lives in the previous ai_decoded mapping.
  const priorDecoded = receipt.raw_ocr_json?.ai_decoded?.decoded_items;
  const sourceItems = items.map((it: any, i: number) => ({
    ...it,
    source_description:
      (Array.isArray(priorDecoded) && priorDecoded[i]?.original_description) ||
      it.item_description,
  }));

  try {
    const decodedResult = await withTimeout(
      decodeItemsWithAi(ai, receipt.vendor_name, receipt.category, sourceItems, 'batch-decode', makeUsageTracker(supabase, userId)),
      GEMINI_TIMEOUT_MS,
      'Gemini decode'
    );


    // Update items in database (parallel; sequential updates on a
    // big Costco receipt added seconds per receipt)
    if (Array.isArray(decodedResult.decoded_items)) {
      const updates = decodedResult.decoded_items
        .map((dec: any, i: number) => ({ dec, originalItem: items[i] }))
        .filter(({ originalItem }: any) => originalItem?.id);
      await Promise.all(
        updates.map(({ dec, originalItem }: any) =>
          supabase
            .from('receipt_items')
            .update({
              item_description: dec.clarified_name || originalItem.item_description,
              category: dec.sub_category || originalItem.category,
            })
            .eq('id', originalItem.id)
            .eq('receipt_id', receipt.id)
        )
      );
      totalItemsUpdated += updates.length;
    }

    // Update receipt notes and raw_ocr_json
    const notesWithoutOldSummary = (receipt.notes || '')
      .split('\n')
      .filter((line: string) => !line.startsWith('[AI Decoded]:'))
      .join('\n')
      .trim();
    const updatedNotes = notesWithoutOldSummary
      ? `${notesWithoutOldSummary}\n[AI Decoded]: ${decodedResult.summary}`
      : decodedResult.summary;

    const updatedRawOcr = {
      ...(receipt.raw_ocr_json || {}),
      ai_decoded: decodedResult,
      ai_decoded_at: new Date().toISOString(),
      ai_decode_run: runId || null,
      ai_decode_error: null,
      ai_decode_attempts: 0,
      ai_decode_dismissed: null,
      decode_checked: true,
    };

    await supabase
      .from('receipts')
      .update({
        notes: updatedNotes,
        raw_ocr_json: updatedRawOcr,
      })
      .eq('id', receipt.id)
      .eq('user_id', userId);

    processedIds.push(receipt.id);
    console.log(
      `[batch-decode] done receipt ${receipt.id} in ${Date.now() - startedAt}ms`
    );
  } catch (geminiErr: any) {
    // Surface the failure instead of silently reporting success;
    // map key/quota errors to something actionable
    const raw = geminiErr?.message || String(geminiErr);
    const friendly = friendlyGeminiError(geminiErr);
    console.error(`[batch-decode] failed receipt ${receipt.id} after ${Date.now() - startedAt}ms:`, raw);
      // Persist the error so the polling client can show why,
      // even if the phone was locked when it happened.
      await supabase
        .from('receipts')
        .update({
          raw_ocr_json: {
            ...(receipt.raw_ocr_json || {}),
            ai_decode_error: { error: friendly, at: new Date().toISOString() },
            ai_decode_attempted_at: new Date().toISOString(),
            // Quota failures are retryable tomorrow, don't count them
            // toward the stop-nagging cap.
            ai_decode_attempts: /quota|rate limit/i.test(friendly)
              ? receipt.raw_ocr_json?.ai_decode_attempts || 0
              : (receipt.raw_ocr_json?.ai_decode_attempts || 0) + 1,
          },
        })
        .eq('id', receipt.id)
        .eq('user_id', userId);
    failures.push({ id: receipt.id, vendor: receipt.vendor_name, error: friendly });
  }
}

  return { processedIds, totalItemsUpdated, failures };
}

export async function POST(request: NextRequest) {
  try {
    // 1. Verify Authentication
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
    const { forceAll = false, async: asyncMode = false, runId } = body;
    const receiptIds = Array.isArray(body.receiptIds) ? body.receiptIds.slice(0, 1000) : body.receiptIds;

    // 2. Query target receipts. No count cap: Decode All means ALL
    // past receipts. Page through in chunks so PostgREST's row cap
    // can't silently truncate a big library.
    const receipts: any[] = [];
    const PAGE = 500;
    for (let from = 0; ; from += PAGE) {
      let query = supabase
        .from('receipts')
        .select('id, vendor_name, category, notes, raw_ocr_json')
        .eq('user_id', user.id)
        .order('transaction_date', { ascending: false })
        .range(from, from + PAGE - 1);
      if (Array.isArray(receiptIds) && receiptIds.length > 0) {
        query = query.in('id', asyncMode ? receiptIds : receiptIds.slice(0, MAX_PER_REQUEST));
      }
      const { data, error: fetchErr } = await query;
      if (fetchErr) throw fetchErr;
      receipts.push(...(data || []));
      if (!data || data.length < PAGE) break;
      if (Array.isArray(receiptIds) && receiptIds.length > 0 && receipts.length >= receiptIds.length) break;
    }

    // Undecoded only, unless forceAll (re-decode). Receipts already
    // stamped with this run id are skipped so a resumed run picks up
    // where the quota/time budget cut it off instead of redoing work.
    const needsDecoding = receipts.filter(
      (r) =>
        (forceAll || receiptNeedsDecode(r)) &&
        !(runId && r.raw_ocr_json?.ai_decode_run === runId)
    );
    const toProcess = asyncMode ? needsDecoding : needsDecoding.slice(0, MAX_PER_REQUEST);
    const remainingCount = needsDecoding.length - toProcess.length;

    if (toProcess.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'All past receipts are already decoded with AI.',
        processedCount: 0,
        totalItemsUpdated: 0,
        failures: [],
        remainingCount: 0,
      });
    }

    if (asyncMode) {
      if (runningUsers.has(user.id)) {
        return NextResponse.json({ success: true, queued: true, alreadyRunning: true, total: toProcess.length, startedAt: new Date().toISOString() }, { status: 202 });
      }
      runningUsers.add(user.id);
      const queue = toProcess;
      const userId = user.id;
      // Runs after the response is sent; the phone can lock, the
      // server keeps decoding and writes results to the DB.
      after(async () => {
        try {
          const result = await decodeReceipts(supabase, userId, apiKey, queue, Date.now() + BACKGROUND_BUDGET_MS, runId);
          console.log(`[batch-decode] background run done: ${result.processedIds.length}/${queue.length} decoded, ${result.failures.length} failed`);
        } catch (err) {
          console.error('[batch-decode] background run crashed:', err);
        } finally {
          runningUsers.delete(userId);
        }
      });
      return NextResponse.json(
        { success: true, queued: true, total: queue.length, startedAt: new Date().toISOString() },
        { status: 202 }
      );
    }

    const { processedIds, totalItemsUpdated, failures } = await decodeReceipts(
      supabase,
      user.id,
      apiKey,
      toProcess,
      Date.now() + BACKGROUND_BUDGET_MS,
      runId
    );

    return NextResponse.json({
      // Partial success is still success; failures ride along so the
      // client can show exactly which receipts didn't decode and why
      success: processedIds.length > 0 || failures.length === 0,
      processedCount: processedIds.length,
      totalItemsUpdated,
      processedIds,
      failures,
      remainingCount,
    });
  } catch (error: any) {
    console.error('Batch Decode Error:', error);
    return NextResponse.json(
      { error: error?.message || 'Failed to batch decode past receipts.' },
      { status: 500 }
    );
  }
}
