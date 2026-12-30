import type { Receipt } from './types';
import { getTipAmount } from './tip';

// Which receipts count as restaurant/dining for tip reprocessing.
// Category is the main signal (OCR and the user both set it); tags and
// vendor names catch receipts filed under General/Other. Groceries is
// explicitly not dining even though it is food.
const DINING_CATEGORY = /dining|restaurant|eating out|takeout|take-out/i;
const DINING_TAG = /^(dining|restaurant|food|takeout|take-out|cafe|coffee|brunch|lunch|dinner)$/i;
const DINING_VENDOR =
  /\b(restaurant|cafe|café|coffee|kitchen|grill|bbq|barbecue|sushi|ramen|pho|pizza|burger|taco|burrito|bakery|bistro|diner|eatery|izakaya|noodle|dumpling|hotpot|hot pot|kbbq|steakhouse|seafood|donut|doughnut|boba|tea house|creamery|taqueria|trattoria|osteria|ramen-ya)\b/i;
// Chains/places whose names carry no dining keyword.
const KNOWN_DINING =
  /\b(demiya|pho momma|taste of original|mcdonald|burger king|wendy|chipotle|starbucks|dunkin|subway|domino|papa john|little caesars|kfc|popeyes|chick-fil-a|in-n-out|five guys|shake shack|sweetgreen|panera|olive garden|applebee|chili|outback|red lobster|cheesecake factory|ihop|denny|waffle house|panda express|pei wei|pf chang|benihana|gen korean|gyu-kaku|haidilao|din tai fung|jollibee|bonchon|wingstop|raising cane|dutch bros|philz|blue bottle|peet|85c|paris baguette|tous les jours|sees candies|meadowlark|chicha|sharetea|gong cha|tiger sugar|happy lemon|le pho|pho hoa|com tam|banh mi|lee sandwich)\b/i;

export function restaurantReason(receipt: Receipt): string | null {
  const category = receipt.category || '';
  if (/grocer/i.test(category)) return null;
  if (DINING_CATEGORY.test(category)) return category;
  const tags = [
    ...((receipt.tags as string[] | null) || []),
    ...((receipt.raw_ocr_json?.tags as string[] | undefined) || []),
  ];
  if (tags.some((t) => DINING_TAG.test(String(t).trim()))) return 'tagged dining';
  const vendor = receipt.vendor_name || '';
  if (DINING_VENDOR.test(vendor) || KNOWN_DINING.test(vendor)) return 'restaurant vendor';
  if (getTipAmount(receipt) > 0) return 'has a tip';
  const rawCategory = receipt.raw_ocr_json?.category || '';
  if (DINING_CATEGORY.test(rawCategory)) return rawCategory;
  return null;
}

export function isRestaurantReceipt(receipt: Receipt): boolean {
  return restaurantReason(receipt) !== null;
}

/** Already reprocessed with tip-aware OCR (success marker in raw json). */
export function isReprocessed(receipt: Receipt): boolean {
  return Boolean(receipt.raw_ocr_json?.reprocessed_at);
}

// Tip-aware OCR went live 2026-12-30 ~20:39 UTC. Every upload since
// then already separates tip from tax at scan time, so those receipts
// never need reprocessing — even ones saved before the explicit
// tip_aware marker below existed.
const TIP_AWARE_SINCE = '2026-12-30T20:40:00Z';

/** Scanned with tip-aware OCR at upload time (no reprocess needed). */
export function isTipAware(receipt: Receipt): boolean {
  if (receipt.raw_ocr_json?.tip_aware) return true;
  return Boolean(receipt.created_at && receipt.created_at >= TIP_AWARE_SINCE);
}

/**
 * Pre-tip-fix dining receipt that still needs a re-read. Receipts whose
 * last reprocess attempt failed stay pending so the banner keeps
 * showing them for a retry.
 */
export function needsTipReprocess(receipt: Receipt): boolean {
  return !isReprocessed(receipt) && !isTipAware(receipt);
}
