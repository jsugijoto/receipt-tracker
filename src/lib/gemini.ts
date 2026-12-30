// Flash-Lite free tier is ~500 requests/day vs ~20/day for gemini-3.6-flash,
// and receipt extraction is easy structured output, so Lite is the default.
// Set GEMINI_MODEL in Vercel env vars to override without a code change.
export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
