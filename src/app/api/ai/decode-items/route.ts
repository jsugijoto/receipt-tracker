import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError } from '@/lib/gemini';
import { decodeItemsWithAi } from '@/lib/decode';
import { makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    // 1. Verify Authentication
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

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

    // 2. Parse Request Body
    const body = await request.json();
    const { receiptId, vendor_name, category, items, saveToDatabase = false } = body;

    if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
      return NextResponse.json(
        { error: 'At least one line item is required to decode.' },
        { status: 400 }
      );
    }

    const ai = new GoogleGenAI({ apiKey });
    const decodedResult = await decodeItemsWithAi(
      ai, vendor_name, category,
      items.map((it: any) => ({
        id: it.id,
        item_description: String(it.item_description || '').slice(0, 255),
        category: String(it.category || '').slice(0, 100),
        source_description: String(
          it.raw_description || it.item_description || it.description || ''
        ).slice(0, 255),
      })),
      'decode-items', makeUsageTracker(supabase, user.id)
    );

    // 5. If saveToDatabase requested and receiptId provided, persist to Supabase
    if (saveToDatabase && receiptId) {
      // Verify receipt ownership
      const { data: receiptRecord } = await supabase
        .from('receipts')
        .select('id, raw_ocr_json, notes')
        .eq('id', receiptId)
        .eq('user_id', user.id)
        .single();

      if (receiptRecord) {
        // Update line items in receipt_items table
        if (Array.isArray(decodedResult.decoded_items)) {
          for (let i = 0; i < decodedResult.decoded_items.length; i++) {
            const dec = decodedResult.decoded_items[i];
            const originalItem = items[i];

            if (originalItem?.id) {
              await supabase
                .from('receipt_items')
                .update({
                  item_description: dec.clarified_name || originalItem.item_description,
                  category: dec.sub_category || originalItem.category,
                })
                .eq('id', originalItem.id)
                .eq('receipt_id', receiptId);
            }
          }
        }

        // Update receipt notes/metadata with AI purchase summary
        const updatedNotes = receiptRecord.notes
          ? `${receiptRecord.notes}\n[AI Decoded]: ${decodedResult.summary}`
          : decodedResult.summary;

        // Keep the original register code verbatim in the mapping;
        // on a re-decode the true original is in the prior mapping.
        const prior = receiptRecord.raw_ocr_json?.ai_decoded?.decoded_items;
        if (Array.isArray(decodedResult.decoded_items)) {
          decodedResult.decoded_items = decodedResult.decoded_items.map((dec: any, i: number) => ({
            ...dec,
            original_description:
              (Array.isArray(prior) && prior[i]?.original_description) ||
              items[i]?.item_description ||
              dec.original_description,
          }));
        }
        const updatedRawOcr = {
          ...(receiptRecord.raw_ocr_json || {}),
          ai_decoded: decodedResult,
          ai_decoded_at: new Date().toISOString(),
          ai_decode_error: null,
        };

        await supabase
          .from('receipts')
          .update({
            notes: updatedNotes,
            raw_ocr_json: updatedRawOcr,
          })
          .eq('id', receiptId)
          .eq('user_id', user.id);
      }
    }

    return NextResponse.json({
      success: true,
      data: decodedResult,
    });
  } catch (error: any) {
    console.error('AI Decode Items Error:', error);
    return NextResponse.json({ error: friendlyGeminiError(error) }, { status: 500 });
  }
}
