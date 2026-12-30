// Per-model AI usage tracking so the app can show free-quota headroom
// and stop before blowing past it. Counts live in the ai_usage table
// (schema.sql section 10). If that table doesn't exist yet, tracking
// fails open: scans still work, Settings just can't show counts.
// These are estimates from this app's own calls only. Google AI Studio
// is authoritative, and limits are per Google project, not per key.

// Free-tier requests/day as read in AI Studio, Dec 2026. Google does
// not guarantee these; they can differ per project.
export const FREE_DAILY_LIMITS: Record<string, number> = {
  'gemini-3.5-flash-lite': 500,
  'gemini-3.1-flash-lite': 500,
  'gemma-4-26b-a4b-it': 14400,
  'gemini-3.6-flash': 20,
};

// Unknown models get the stingiest known free limit.
export function freeDailyLimit(model: string): number {
  return FREE_DAILY_LIMITS[model] ?? 20;
}

// Stop at 95% of the free limit, leaving headroom for calls made
// outside this app on the same Google project.
export const QUOTA_STOP_FRACTION = 0.95;

// Daily quotas reset at midnight Pacific. Return that instant (UTC ISO)
// for the current Pacific day, and for the current Pacific month.
function pacificParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

function pacificMidnightUtc(year: number, month: number, day: number): Date {
  // Guess UTC midnight, then correct by the Pacific offset at that guess.
  const guess = Date.UTC(year, month - 1, day);
  const p = pacificParts(new Date(guess));
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return new Date(guess + (guess - asUtc));
}

export function pacificDayStart(now = new Date()): Date {
  const p = pacificParts(now);
  return pacificMidnightUtc(p.year, p.month, p.day);
}

export function pacificMonthStart(now = new Date()): Date {
  const p = pacificParts(now);
  return pacificMidnightUtc(p.year, p.month, 1);
}

export interface UsageTracker {
  // True when today's count for this model is at/over the stop line.
  isExhausted(model: string): Promise<boolean>;
  log(model: string, label: string, ok: boolean): Promise<void>;
}

// Gemini free limits are per Google project, shared by every user of
// this app, so the count must be global, not per user. The RPC
// (schema.sql section 15) counts all users without exposing rows;
// fall back to the caller's own rows if it isn't installed yet.
async function globalUsedToday(supabase: any, userId: string, model: string): Promise<number> {
  const since = pacificDayStart().toISOString();
  try {
    const { data, error } = await supabase.rpc('ai_usage_today', {
      p_model: model,
      p_since: since,
    });
    if (!error && typeof data === 'number') return data;
  } catch {}
  const { count } = await supabase
    .from('ai_usage')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('model', model)
    .gte('created_at', since);
  return count ?? 0;
}

export function makeUsageTracker(supabase: any, userId: string): UsageTracker {
  return {
    async isExhausted(model) {
      try {
        // Per-user burst cap on top of the shared daily stop line, so
        // one account (or a script with a stolen session) cannot burn
        // the whole group's free quota in an afternoon. Batch decode
        // of a normal library stays well under this.
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const { count: mine } = await supabase
          .from('ai_usage')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', userId)
          .gte('created_at', hourAgo);
        if ((mine ?? 0) >= 150) return true;
        const count = await globalUsedToday(supabase, userId, model);
        return count >= Math.floor(freeDailyLimit(model) * QUOTA_STOP_FRACTION);
      } catch {
        return false;
      }
    },
    async log(model, label, ok) {
      try {
        // RPC-only writes (schema.sql section 16): model allowlist,
        // server timestamp, burst cap. Direct insert is the
        // pre-migration fallback.
        const { error } = await supabase.rpc('log_ai_usage', {
          p_model: model,
          p_label: label,
          p_ok: ok,
        });
        if (error) {
          await supabase.from('ai_usage').insert({ user_id: userId, model, label, ok });
        }
      } catch {
        // best effort only, never fail a scan over bookkeeping
      }
    },
  };
}

// Remaining free requests today, shared across OCR / decode / chat
// because every AI route logs to ai_usage with the same tracker.
// "remaining" counts down to the 95% stop line, not the hard limit,
// so the UI number is what the app will actually let you use.
export interface QuotaStatus {
  model: string;
  used_today: number;
  free_daily_limit: number;
  stop_at: number;
  remaining: number;
}

export async function getQuotaStatus(
  supabase: any,
  userId: string,
  models: string[]
): Promise<QuotaStatus[]> {
  const out: QuotaStatus[] = [];
  for (const model of models) {
    let used = 0;
    try {
      used = await globalUsedToday(supabase, userId, model);
    } catch {
      used = 0;
    }
    const limit = freeDailyLimit(model);
    const stopAt = Math.floor(limit * QUOTA_STOP_FRACTION);
    out.push({
      model,
      used_today: used,
      free_daily_limit: limit,
      stop_at: stopAt,
      remaining: Math.max(0, stopAt - used),
    });
  }
  return out;
}
