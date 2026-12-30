import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { generateContentWithFallback } from '@/lib/gemini';
import type { UsageTracker } from '@/lib/usage';

// One shared decode prompt/pass for upload auto-decode, single-receipt
// clarify, and batch backfill, so every path expands codes the same way.
export function decodePrompt(vendor: string, category: string, items: any[]): string {
  return `You are an expert retail POS (Point of Sale), grocery receipt, and SKU decoding specialist.
Receipts print cryptic, truncated register text. Your job is to turn EVERY item into plain English a consumer immediately understands. Never return the register text unchanged, and never return an all-caps abbreviation as the clarified name.

Store / Vendor: "${vendor || 'Retail Store'}"
Category: "${category || 'General'}"

Items to decode:
${JSON.stringify(
    items.map((it: any) => ({
      original_description: it.source_description || it.raw_description || it.item_description,
      quantity: it.quantity || 1,
      price: it.total_price || it.price || 0,
      category: it.category,
    })),
    null,
    2
  )}

Abbreviation table (expand these and anything similar):
- Brands: KS = Kirkland Signature (Costco), GV = Great Value (Walmart), TJ = Trader Joe's, 365 = Whole Foods 365, MM = Member's Mark (Sam's Club), FS = First Street, SE = Signature Select
- Costco/grocery: ORG = Organic, EVOO = Extra Virgin Olive Oil, AVO = Avocado, CHK = Chicken, BRST = Breast, BNLS = Boneless, SKNLS = Skinless, GRND = Ground, BF = Beef, WHL = Whole, MLK = Milk, YGRT = Yogurt, FRZN = Frozen, VEG = Vegetable, ASSRT = Assorted, TP = Toilet Paper, PT = Paper Towels, DBL = Double, CHS = Cheese, BRGR = Burger, HDW = Hardware, BLT = Bolt
- Sizes/packs: 2L = 2 Liters, 4CT = 4-Pack, 30PK = 30-Pack, OZ = Ounces, LB/LBS = Pounds, GAL = Gallon, FL OZ = Fluid Ounces, EA = Each

Examples:
- "KS ORG EVOO 2L" -> "Kirkland Signature Organic Extra Virgin Olive Oil 2 Liters"
- "AVO HASS 4CT" -> "Hass Avocados 4-Pack"
- "CHK BRST BNLS SKNLS" -> "Boneless Skinless Chicken Breast"
- "BANANA 4011" -> "Yellow Bananas"
- "TP ULTRA 30PK" -> "Ultra Toilet Paper 30-Pack"

TASKS:
1. Decode each item, in the same order, into a clear natural English name:
   - Expand every abbreviation, brand, cut, size, weight, and pack count.
   - If an item is an opaque SKU/barcode, deduce it from store, price, and neighboring items, or label it cleanly (e.g. "Store SKU Item #123"). Do not repeat the raw code.
   - Brief "explanation" of the acronyms, clean "sub_category" (e.g. "Produce", "Pantry", "Household", "Meat", "Snacks"), confidence "high" | "medium" | "low".
2. "summary": friendly 1-2 sentences answering "What did I buy here?".
3. "key_highlights": 2 to 4 main item names.`;
}

export async function decodeItemsWithAi(
  ai: GoogleGenAI,
  vendor: string,
  category: string,
  items: any[],
  label: string,
  tracker?: UsageTracker
): Promise<any> {
  const response = await generateContentWithFallback(
    ai,
    {
      contents: [{ role: 'user', parts: [{ text: decodePrompt(vendor, category, items) }] }],
      config: {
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
    },
    label,
    tracker
  );
  const result = JSON.parse(response.text?.trim() || '{}');
  // Original register code kept verbatim, whatever the model echoed.
  if (Array.isArray(result.decoded_items)) {
    result.decoded_items = result.decoded_items.map((dec: any, i: number) => ({
      ...dec,
      original_description:
        items[i]?.source_description ||
        items[i]?.raw_description ||
        items[i]?.item_description ||
        dec.original_description,
    }));
  }
  return result;
}
