// POST JSON with one retry on transient network failures.
// iOS Safari surfaces dropped connections as TypeError "Load failed";
// a single retry recovers most of those. Also parses safely so a
// non-JSON platform error (413/504 HTML) becomes a readable message.
//
// Long-running, non-idempotent calls (AI decode) should pass
// { retries: 0 } so a dropped connection doesn't silently re-run
// the whole job, and a timeout that fits inside the server limit.
export async function postJson(
  url: string,
  body: unknown,
  options: { timeoutMs?: number; retries?: number } = {}
): Promise<{ res: Response; json: any }> {
  const timeoutMs = options.timeoutMs ?? 90000;
  const maxAttempts = (options.retries ?? 1) + 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = {
          error:
            res.status === 413
              ? 'File is too large to upload. Try a smaller photo or PDF.'
              : res.status === 504
                ? 'The server took too long and timed out. Please try again.'
                : `Server error (${res.status}). Please try again.`,
        };
      }
      return { res, json };
    } catch (err: any) {
      lastError = err;
      const transient =
        err?.name === 'TypeError' || /load failed|failed to fetch|network/i.test(err?.message || '');
      if (!transient || attempt === maxAttempts - 1) break;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  const err: any = lastError;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    throw new Error('Request timed out. Check your connection and try again.');
  }
  throw new Error('Network error reaching the server. Check your connection and try again.');
}
