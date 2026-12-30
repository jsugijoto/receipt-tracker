// Heuristic: does this item name still look like raw register text?
// Used to (a) auto-run a decode pass after OCR, and (b) catch past
// receipts that were marked ai_decoded but whose "clarified" names
// are still cryptic codes, so Decode All backfills them too.

const ABBREV_TOKENS = new Set([
  'KS', 'ORG', 'EVOO', 'BNLS', 'SKNLS', 'CHK', 'BRST', 'GRND', 'BF', 'PK',
  'CT', 'OZ', 'LB', 'LBS', 'TP', 'PT', 'AVO', 'HASS', 'ULTRA', 'DBL', 'CHS',
  'HDW', 'BLT', 'GV', 'TJ', 'WHL', 'MLK', 'YGRT', 'FRZN', 'VEG', 'ASSRT',
  'VAR', 'EA', 'QTY', 'GAL', 'FL', 'ML', 'KG', 'GM', 'PC', 'PCS', 'BX',
]);

export function looksLikeRegisterCode(name: string | null | undefined): boolean {
  if (!name) return false;
  const text = name.trim();
  if (text.length < 3) return false;
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (!letters) return true; // pure SKU/barcode number
  const upper = letters.replace(/[^A-Z]/g, '').length;
  const upperRatio = upper / letters.length;
  const tokens = text.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const hasAbbrev = tokens.some((t) => ABBREV_TOKENS.has(t));
  const hasDigit = /\d/.test(text);
  const shortTokens = tokens.length > 0 && tokens.every((t) => t.length <= 5);
  // "KS ORG EVOO 2L", "CHK BRST BNLS SKNLS", "BANANA 4011", "TP ULTRA 30PK"
  if (upperRatio >= 0.8 && (hasAbbrev || hasDigit || shortTokens)) return true;
  if (hasAbbrev && upperRatio >= 0.6) return true;
  return false;
}

export function itemsNeedDecode(items: { item_description?: string }[] | null | undefined): boolean {
  return Array.isArray(items) && items.some((it) => looksLikeRegisterCode(it.item_description));
}

// A receipt needs (re)decoding if it was never decoded, or its stored
// clarified names still look like register codes.
export function receiptNeedsDecode(receipt: { raw_ocr_json?: any }): boolean {
  const raw = receipt.raw_ocr_json || {};
  if (raw.ai_decode_dismissed) return false;
  // Repeated non-quota failures: stop nagging, Re-decode all still forces.
  if ((raw.ai_decode_attempts || 0) >= 3 && raw.ai_decode_error) return false;
  const decoded = raw.ai_decoded;
  if (!decoded) {
    // Plain-English receipts never get an ai_decoded marker (auto-decode
    // only runs on coded names), so absence of the marker alone used to
    // flag them forever. Only prompt when stored items actually look coded.
    if (raw.decode_checked) return false;
    const items = raw.items;
    if (Array.isArray(items) && items.length > 0) {
      return items.some((it: any) => looksLikeRegisterCode(it.item_description));
    }
    return true;
  }
  const items = decoded.decoded_items;
  if (!Array.isArray(items) || items.length === 0) return false;
  return items.some((d: any) => looksLikeRegisterCode(d.clarified_name));
}
