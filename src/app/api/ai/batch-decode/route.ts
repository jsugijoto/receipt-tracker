import { NextRequest, NextResponse, after } from 'next/server';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { GEMINI_MODEL } from '@/lib/gemini';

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
  deadline: number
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
        },
      })
      .eq('id', receipt.id)
      .eq('user_id', userId);
    processedIds.push(receipt.id);
    continue;
  }

  const prompt = `You are an expert retail POS (Point of Sale), grocery receipt, and SKU decoding specialist.
Receipts frequently print cryptic, truncated, or abbreviated register text (e.g. "KS ORG EVOO 2L", "AVO HASS 4CT", "TP ULTRA 30PK", "XYZ 123", "CHK BRST BNLS SKNLS", "BANANA 4011", "HDW HEX BLT 1/4").

Store / Vendor: "${receipt.vendor_name || 'Retail Store'}"
Category: "${receipt.category || 'General'}"

Items to decode:
${JSON.stringify(
  items.map((it: any) => ({
original_description: it.item_description,
quantity: it.quantity || 1,
price: it.total_price || 0,
category: it.category,
  })),
  null,
  2
)}

TASKS:
1. Decode each item into a clear, natural English name that a consumer would immediately understand:
   - Expand brand abbreviations (e.g. KS -> Kirkland Signature, GV -> Great Value, TJ -> Trader Joe's).
   - Expand food cuts, sizes, weights, and packaging (e.g. "BNLS SKNLS" -> "Boneless Skinless", "2L" -> "2 Liters", "4CT" -> "4-Pack").
   - If an item is an opaque POS SKU/code (e.g. "XYZ 123" or barcode), deduce what it likely represents in this store's context or label cleanly (e.g. "Store SKU Item #123").
   - Provide a brief "explanation" of acronyms.
   - Assign a clean "sub_category" (e.g. "Produce", "Pantry", "Household", "Snacks", "Meat", "Hardware").
   - Confidence: "high", "medium", or "low".

2. Provide an overarching "summary":
   - A friendly 1-2 sentence overview answering "What did I buy here?".

3. Provide "key_highlights":
   - 2 to 4 bullet highlight names of the main items.`;

  try {
    const response = await withTimeout(
      ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        // Decoding register codes doesn't need deep reasoning;
        // default thinking made single receipts take 40s+.
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            key_highlights: { type: Type.ARRAY, items: { type: Type.STRING } },
            decoded_items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  original_description: { type: Type.STRING },
                  clarified_name: { type: Type.STRING },
                  explanation: { type: Type.STRING },
                  sub_category: { type: Type.STRING },
                  confidence: { type: Type.STRING, enum: ['high', 'medium', 'low'] },
                },
                required: ['original_description', 'clarified_name'],
              },
            },
          },
          required: ['summary', 'decoded_items'],
        },
      },
      }),
      GEMINI_TIMEOUT_MS,
      'Gemini decode'
    );

    const outputText = response.text?.trim() || '{}';
    const decodedResult = JSON.parse(outputText);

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
    const updatedNotes = receipt.notes
      ? receipt.notes.includes(decodedResult.summary)
        ? receipt.notes
        : `${receipt.notes}\n[AI Decoded]: ${decodedResult.summary}`
      : decodedResult.summary;

    const updatedRawOcr = {
      ...(receipt.raw_ocr_json || {}),
      ai_decoded: decodedResult,
    ai_decode_error: null,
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
    const friendly = /api key|api_key|permission|unauthenticated/i.test(raw)
      ? 'Gemini rejected the API key. Check GEMINI_API_KEY in Vercel / Google AI Studio.'
      : /quota|rate limit|resource_exhausted|429/i.test(raw)
        ? 'Gemini quota or rate limit hit. Wait a bit and try again.'
        : raw;
    console.error(`[batch-decode] failed receipt ${receipt.id} after ${Date.now() - startedAt}ms:`, raw);
      // Persist the error so the polling client can show why,
      // even if the phone was locked when it happened.
      await supabase
        .from('receipts')
        .update({
          raw_ocr_json: {
            ...(receipt.raw_ocr_json || {}),
            ai_decode_error: { error: friendly, at: new Date().toISOString() },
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

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: 'Server configuration error: GEMINI_API_KEY is not set.' },
        { status: 500 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const { receiptIds, limit = 20, forceAll = false, async: asyncMode = false } = body;

    // 2. Query target receipts
    let query = supabase
      .from('receipts')
      .select('id, vendor_name, category, notes, raw_ocr_json')
      .eq('user_id', user.id)
      .order('transaction_date', { ascending: false });

    if (Array.isArray(receiptIds) && receiptIds.length > 0) {
      query = query.in('id', asyncMode ? receiptIds : receiptIds.slice(0, MAX_PER_REQUEST));
    } else if (!forceAll) {
      // Fetch extra rows: the undecoded filter runs below, so limiting
      // here first would shrink the batch whenever recent receipts are
      // already decoded.
      query = query.limit(Math.max(limit, MAX_PER_REQUEST) * 4);
    }

    const { data: receipts, error: fetchErr } = await query;
    if (fetchErr) throw fetchErr;

    // Filter to those that truly need decoding unless forceAll is specified,
    // then cap to what fits inside one function invocation.
    const needsDecoding = forceAll
      ? receipts || []
      : (receipts || []).filter((r) => !r.raw_ocr_json?.ai_decoded);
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
        return NextResponse.json({ success: true, queued: true, alreadyRunning: true, total: toProcess.length }, { status: 202 });
      }
      runningUsers.add(user.id);
      const queue = toProcess;
      const userId = user.id;
      // Runs after the response is sent; the phone can lock, the
      // server keeps decoding and writes results to the DB.
      after(async () => {
        try {
          const result = await decodeReceipts(supabase, userId, apiKey, queue, Date.now() + BACKGROUND_BUDGET_MS);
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
      Date.now() + BACKGROUND_BUDGET_MS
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
