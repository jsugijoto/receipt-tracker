import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { UsageTracker } from '@/lib/usage';

// Flash-Lite free tier is ~500 requests/day vs ~20/day for gemini-3.6-flash,
// and receipt extraction is easy structured output, so Lite is the default.
// Set GEMINI_MODEL in Vercel env vars to override without a code change.
export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

// Fallbacks have their own free-tier quota buckets, so when the primary
// is busy (503 high demand) or rate-limited (429), another model often
// answers right away. Override with GEMINI_FALLBACK_MODELS (comma list).
const DEFAULT_FALLBACKS = ['gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it'];
export const GEMINI_FALLBACK_MODELS = (
  process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(',').map((m) => m.trim()).filter(Boolean)
    : DEFAULT_FALLBACKS
).filter((m) => m !== GEMINI_MODEL);

// Free-plan only, hard rule: the chain may only contain models with a
// known free tier. A GEMINI_MODEL / GEMINI_FALLBACK_MODELS override
// naming anything else is dropped rather than risking paid usage.
export const FREE_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it'];
export const GEMINI_MODEL_CHAIN = [GEMINI_MODEL, ...new Set(GEMINI_FALLBACK_MODELS)].filter((m) =>
  FREE_MODELS.includes(m)
);
if (GEMINI_MODEL_CHAIN.length === 0) GEMINI_MODEL_CHAIN.push(FREE_MODELS[0]);

function errorText(error: any): string {
  return String(error?.message || error || '');
}

// The SDK surfaces API errors as a raw JSON string, e.g.
// {"error":{"code":503,"message":"...high demand...","status":"UNAVAILABLE"}}
function parseApiError(error: any): { code?: number; status?: string; message?: string } {
  const text = errorText(error);
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      const parsed = JSON.parse(text.slice(start));
      const inner = parsed?.error ?? parsed;
      return {
        code: Number(inner?.code) || undefined,
        status: inner?.status,
        message: inner?.message,
      };
    } catch {
      // not JSON after all
    }
  }
  return {
    code: Number(error?.status ?? error?.code) || undefined,
    status: error?.statusText,
    message: text || undefined,
  };
}

function isRetryable(error: any): boolean {
  const { code, status, message } = parseApiError(error);
  if (code === 503 || code === 429) return true;
  const haystack = `${status || ''} ${message || ''} ${errorText(error)}`;
  return /UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|quota|rate limit/i.test(haystack);
}

// A daily-quota 429 won't clear in seconds; retrying the same model just
// burns attempts. Skip straight to the next model's quota bucket.
function isDailyQuota(error: any): boolean {
  const { message } = parseApiError(error);
  return /per day|daily|limit:\s*\d+/i.test(`${message || ''} ${errorText(error)}`);
}

// Plain-English error for the UI; never leak the raw API JSON.
export function friendlyGeminiError(error: any): string {
  const { code, status, message } = parseApiError(error);
  const haystack = `${status || ''} ${message || ''} ${errorText(error)}`;
  if (/api key|API_KEY_INVALID|permission|unauthenticated/i.test(haystack)) {
    return 'Gemini rejected the API key. Check GEMINI_API_KEY in Vercel / Google AI Studio.';
  }
  if (code === 503 || /UNAVAILABLE|high demand|overloaded/i.test(haystack)) {
    return 'Gemini is busy right now (high demand). Wait a minute and try again.';
  }
  if (code === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(haystack)) {
    return 'Gemini quota or rate limit hit. Wait a bit and try again.';
  }
  if (/timed out/i.test(haystack)) {
    return 'Gemini took too long to respond. Try again.';
  }
  // Short plain messages are fine to show; JSON blobs and stack-y text are not.
  const plain = (message || '').trim();
  if (plain && plain.length <= 200 && !plain.startsWith('{')) return plain;
  return "Gemini couldn't process that receipt. Try again in a minute.";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// generateContent with retry + model fallback:
// - 503/429 on a model: retry it with exponential backoff (1s, 2s, +jitter)
// - still failing (or daily quota): move to the next model in the chain
// - non-retryable errors (bad key, bad request) throw immediately
// Params are the usual generateContent params minus `model`.
export async function generateContentWithFallback(
  ai: GoogleGenAI,
  params: Record<string, any>,
  label = 'Gemini',
  tracker?: UsageTracker
): Promise<any> {
  let lastError: any;
  let skippedForQuota = 0;
  for (const model of GEMINI_MODEL_CHAIN) {
    // Hard stop before the free daily limit: skip to the next model's
    // bucket instead of risking a charge / hard 429.
    if (tracker && (await tracker.isExhausted(model))) {
      console.warn(`[${label}] ${model} at free-quota stop line, skipping`);
      skippedForQuota++;
      continue;
    }
    // Gemma only accepts minimal/high thinking; LOW would 400.
    const config =
      model.startsWith('gemma') && params.config?.thinkingConfig
        ? {
            ...params.config,
            thinkingConfig: { ...params.config.thinkingConfig, thinkingLevel: ThinkingLevel.MINIMAL },
          }
        : params.config;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await ai.models.generateContent({ ...params, config, model } as any);
        if (tracker) await tracker.log(model, label, true);
        if (model !== GEMINI_MODEL || attempt > 0) {
          console.log(`[${label}] succeeded on ${model} (attempt ${attempt + 1})`);
        }
        return response;
      } catch (error: any) {
        lastError = error;
        if (tracker) await tracker.log(model, label, false);
        if (!isRetryable(error)) throw error;
        const { code } = parseApiError(error);
        console.warn(
          `[${label}] ${model} attempt ${attempt + 1} failed (${code || 'retryable'}): ${friendlyGeminiError(error)}`
        );
        if (isDailyQuota(error)) break; // next model's bucket instead
        if (attempt < 2) {
          await sleep(1000 * 2 ** attempt + Math.random() * 500);
        }
      }
    }
    console.warn(`[${label}] ${model} exhausted, trying next model in chain`);
  }
  if (!lastError && skippedForQuota > 0) {
    throw new Error(
      'Daily free AI quota reached for every model. It resets at midnight Pacific, try again tomorrow.'
    );
  }
  throw lastError;
}
