import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { generateContentWithFallback } from '@/lib/gemini';
import type { UsageTracker } from '@/lib/usage';
import { reconcileAmounts } from '@/lib/tip';
import { decodeItemsWithAi } from '@/lib/decode';
import { looksLikeRegisterCode } from '@/lib/decodeDetect';

// Shared receipt extraction used by upload OCR and by reprocessing old
// receipts from their stored images. One prompt/schema so a reprocess
// gets exactly the tip-aware parsing new uploads get.
const PROMPT = `You are an expert receipt and invoice parsing assistant.
Analyze this receipt or invoice document (image or PDF) and extract:
1. The vendor/merchant name (clean and normalized, e.g. "Target", "Costco", "Shell").
2. The transaction date in strictly YYYY-MM-DD format. If year is ambiguous or missing, assume recent current year (2026).
3. The total amount paid as a positive floating number. This is the FINAL amount charged, after tax and tip. If there is a handwritten final total (e.g. on a restaurant card slip), that handwritten total wins over the printed total.
4. The amounts breakdown, as floating numbers:
   - subtotal_amount: the printed subtotal before tax and tip (or the sum of line items if no subtotal is printed).
   - tax_amount: ONLY the explicitly printed tax. Check for lines labeled "Tax", "Sales Tax", "HST", "GST", "VAT", "State Tax", etc. and extract that exact number. NEVER derive tax as total minus items: on restaurant receipts that gap is usually the tip. If no tax line is printed, return 0.00.
   - tip_amount: any tip or gratuity actually paid. Check for printed lines labeled "Tip", "Gratuity", "Service Charge", "Auto Gratuity", AND handwritten amounts written on a Tip/Gratuity line or added by hand near the total (common on card slips). A blank tip line means 0 unless a handwritten final total implies one. Do NOT use the suggested-tip table (18%/20%/25% examples) as the tip paid. If the final total exceeds subtotal + tax and no tip line is filled in, set tip_amount to that difference.
   - Reconcile before answering: subtotal_amount + tax_amount + tip_amount should equal total_amount (within a few cents, allowing discounts/fees). If it does not, re-read the handwritten amounts and the final total.
5. The overarching primary spending category: "Groceries", "Dining", "Electronics", "Transportation", "Utilities", "Home & Hardware", "Healthcare", "Entertainment", or "Other".
6. An itemized list of all purchased products/services:
   - item_description: A clear, human-readable product name in plain English, NEVER the all-caps register abbreviation itself. If the receipt prints cryptic register abbreviations, POS codes, or SKUs (e.g. 'KS ORG EVOO 2L', 'AVO HASS 4CT', 'CHK BRST BNLS', 'XYZ 123', 'BANANA 4011'), expand them into plain English (e.g. 'Kirkland Organic Extra Virgin Olive Oil 2L', 'Hass Avocados (4-pack)', 'Boneless Skinless Chicken Breast', 'Yellow Bananas'). If an item is an opaque SKU or code like 'XYZ 123', deduce what it represents from context or label it cleanly (e.g. 'Store SKU Item #123').
   - raw_description: The exact literal characters printed on the receipt line.
   - quantity, unit price, total price, and specific item category.
7. A concise 1-2 sentence overall summary of what was purchased (e.g. "Purchased pantry cooking essentials and fresh organic produce at Costco.").`;

export async function extractReceipt(
  ai: GoogleGenAI,
  base64: string,
  mimeType: string,
  label = 'ocr',
  tracker?: UsageTracker
): Promise<any> {
  const cleanBase64 = base64.replace(/^data:[^;]+;base64,/, '');
  const response = await generateContentWithFallback(
    ai,
    {
      contents: [
        {
          role: 'user',
          parts: [
            { text: PROMPT },
            { inlineData: { mimeType, data: cleanBase64 } },
          ],
        },
      ],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            vendor_name: { type: Type.STRING },
            transaction_date: { type: Type.STRING, description: 'YYYY-MM-DD' },
            total_amount: {
              type: Type.NUMBER,
              description: 'Final amount charged, after tax and tip; handwritten final total wins',
            },
            subtotal_amount: { type: Type.NUMBER, description: 'Subtotal before tax and tip' },
            tax_amount: {
              type: Type.NUMBER,
              description: 'Explicitly printed sales tax only; never total minus items',
            },
            tip_amount: {
              type: Type.NUMBER,
              description: 'Tip/gratuity/service charge actually paid, printed or handwritten; 0 if none',
            },
            category: { type: Type.STRING },
            summary: { type: Type.STRING, description: '1-2 sentence human-readable summary of what was bought' },
            notes: { type: Type.STRING },
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  item_description: { type: Type.STRING, description: 'Decoded, human-readable product name' },
                  raw_description: { type: Type.STRING, description: 'Exact raw text on receipt' },
                  quantity: { type: Type.NUMBER },
                  unit_price: { type: Type.NUMBER },
                  total_price: { type: Type.NUMBER },
                  category: { type: Type.STRING },
                },
                required: ['item_description', 'raw_description', 'total_price'],
              },
            },
          },
          required: [
            'vendor_name',
            'transaction_date',
            'total_amount',
            'subtotal_amount',
            'tax_amount',
            'tip_amount',
            'category',
            'items',
          ],
        },
      },
    },
    label,
    tracker
  );

  const parsedData = JSON.parse(response.text?.trim() || '{}');

  // Reconcile subtotal + tax + tip = total. The old code folded any
  // total-minus-items gap into tax, which swallowed restaurant tips.
  const itemsSum = Array.isArray(parsedData.items)
    ? parsedData.items.reduce((acc: number, it: any) => acc + (Number(it.total_price) || 0), 0)
    : 0;
  Object.assign(
    parsedData,
    reconcileAmounts({
      itemsSum,
      subtotal: parsedData.subtotal_amount,
      tax: parsedData.tax_amount,
      tip: parsedData.tip_amount,
      total: parsedData.total_amount,
      category: parsedData.category,
    })
  );

  if (!parsedData.notes && parsedData.summary) {
    parsedData.notes = parsedData.summary;
  }
  // Marker saved into raw_ocr_json at upload: this scan already
  // separated tip from tax, so it never needs tip reprocessing.
  parsedData.tip_aware = true;

  // Auto-decode register codes. The OCR pass alone often copies the
  // printed abbreviation into item_description despite the prompt
  // (Flash-Lite, low thinking, one pass doing amounts + items), and
  // decode used to be a manual button nobody tapped. A dedicated
  // second pass runs whenever any item still looks coded; original
  // text stays in raw_description.
  const items = Array.isArray(parsedData.items) ? parsedData.items : [];
  const coded = items.some(
    (it: any) =>
      looksLikeRegisterCode(it.item_description) || looksLikeRegisterCode(it.raw_description)
  );
  if (items.length > 0 && !coded) parsedData.decode_checked = true;
  if (items.length > 0 && coded) {
    try {
      const decoded = await decodeItemsWithAi(
        ai,
        parsedData.vendor_name,
        parsedData.category,
        items.map((it: any) => ({
          ...it,
          source_description: it.raw_description || it.item_description,
        })),
        `${label}-decode`,
        tracker
      );
      if (Array.isArray(decoded.decoded_items)) {
        parsedData.items = items.map((it: any, i: number) => ({
          ...it,
          raw_description: it.raw_description || it.item_description,
          item_description: decoded.decoded_items[i]?.clarified_name || it.item_description,
          category: decoded.decoded_items[i]?.sub_category || it.category,
        }));
        parsedData.ai_decoded = decoded;
        if (decoded.summary) parsedData.summary = decoded.summary;
      }
    } catch (err) {
      // Save still works with raw names; no ai_decoded marker means
      // Decode All backfill picks this receipt up later.
      console.warn('[ocr] auto-decode failed, keeping raw item names:', err);
    }
  }
  return parsedData;
}
