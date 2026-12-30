import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError, generateContentWithFallback, GEMINI_MODEL_CHAIN } from '@/lib/gemini';
import { getQuotaStatus, makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';
import { buildFacts, deterministicAnswer } from '@/lib/ask';

export const maxDuration = 60;

// Page through a table under the caller's RLS policies. No user_id
// filter on purpose: RLS already scopes rows to what this user may
// see (their own receipts plus shared-folder ones), same as the UI.
async function fetchAll(supabase: any, table: string, columns: string) {
  const rows: any[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .range(from, from + 999);
    if (error || !data?.length) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) {
    return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
  }
  const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
  return NextResponse.json({ quota });
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    if (!(await isAllowedUser(supabase))) {
      return NextResponse.json({ error: NOT_ALLOWED_MESSAGE }, { status: 403 });
    }
    const body = await request.json().catch(() => ({}));
    const question = String(body.question || '').trim().slice(0, 500);
    if (!question) {
      return NextResponse.json({ error: 'Ask a question first.' }, { status: 400 });
    }
    const history = Array.isArray(body.history)
      ? body.history.slice(-6).map((h: any) => ({
          role: h.role === 'assistant' ? 'assistant' : 'user',
          text: String(h.text || '').slice(0, 1000),
        }))
      : [];

    const [receipts, items, collections, splitRows, members] = await Promise.all([
      fetchAll(
        supabase,
        'receipts',
        'id, vendor_name, transaction_date, total_amount, tax_amount, tip_amount, category, tags, collection_id, paid_by, raw_ocr_json'
      ),
      fetchAll(supabase, 'receipt_items', 'receipt_id, item_description, quantity, total_price, category'),
      fetchAll(supabase, 'collections', 'id, name, kind'),
      fetchAll(supabase, 'receipt_splits', 'receipt_id, member_id, email, share_amount'),
      fetchAll(supabase, 'collection_members', 'id, display_name, email'),
    ]);

    const folderNames = new Map<string, string>(
      collections.filter((c: any) => c.kind !== 'single').map((c: any) => [c.id, c.name])
    );
    const memberNames = new Map<string, string>(
      members.map((m: any) => [m.id, m.display_name || m.email || 'Someone'])
    );
    const splits = splitRows.map((s: any) => ({
      receipt_id: s.receipt_id,
      display_name: (s.member_id && memberNames.get(s.member_id)) || s.email || null,
      amount: Number(s.share_amount) || 0,
    }));
    const facts = buildFacts(question, receipts, items, folderNames, splits);
    const scope = facts.period || facts.all_time;
    const meta = {
      receipt_count: scope.receipt_count,
      date_range: scope.date_range,
      period_label: facts.period_asked?.label || 'all time',
    };

    const quotaBefore = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
    const apiKey = process.env.GEMINI_API_KEY;
    const anyQuotaLeft = quotaBefore.some((q) => q.remaining > 0);

    // Free plan hard stop: no AI call at all once every free model is
    // at its stop line. The computed answer still goes out, it just
    // is not phrased by the model.
    if (!apiKey || !anyQuotaLeft) {
      return NextResponse.json({
        answer:
          deterministicAnswer(question, facts) +
          '\n\n(Free AI quota for today is used up, so this is the computed answer without AI phrasing. It resets at midnight Pacific.)',
        meta,
        quota: quotaBefore,
        ai_used: false,
      });
    }

    // Structured query plan, computed in code before the model runs.
    // The model only classifies intent and phrases; it never searches,
    // aggregates, or does arithmetic.
    const plan = {
      intent: facts.search
        ? 'search_spending'
        : facts.period_asked
          ? 'period_summary'
          : 'overall_summary',
      period: facts.period_asked,
      search_terms: facts.search?.terms || [],
      basis: facts.search?.matched_item_count
        ? 'line_items_preferred'
        : facts.search
          ? 'whole_receipts'
          : 'receipt_totals',
    };

    const systemInstruction = `You are the receipt assistant inside a personal receipt tracker. Rules, no exceptions:
1. Answer only about the user's receipt data in FACTS. Anything else (general knowledge, advice, weather, code, chit-chat beyond a greeting): reply exactly "I can only answer questions about your receipts."
2. Never compute, estimate, round differently, or invent a number. Copy every dollar amount, count, and date verbatim from FACTS.
3. Analysis is already done in FACTS. Do not reason beyond picking the relevant precomputed figures.
4. Always cite the basis: receipt count and date range, and whole-receipt vs line-item total when search results are used.
5. Be short: 2-5 sentences or a short bullet list. No markdown headers, no preamble.
6. If FACTS lacks what was asked, say that plainly instead of guessing.
Return JSON: {"intent": one of search_spending|period_summary|overall_summary|out_of_scope, "answer": string}.`;

    const prompt = `${history.length ? `Recent conversation:\n${history.map((h: any) => `${h.role}: ${h.text}`).join('\n')}\n\n` : ''}Question: ${question}

QUERY_PLAN (computed in code): ${JSON.stringify(plan)}

FACTS (computed in code, the only numbers you may use):
${JSON.stringify(facts)}`;

    try {
      const ai = new GoogleGenAI({ apiKey });
      const response = await generateContentWithFallback(
        ai,
        {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            systemInstruction,
            temperature: 0,
            topP: 0.1,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                intent: {
                  type: Type.STRING,
                  enum: ['search_spending', 'period_summary', 'overall_summary', 'out_of_scope'],
                },
                answer: { type: Type.STRING },
              },
              required: ['intent', 'answer'],
            },
          },
        },
        'ask-chat',
        makeUsageTracker(supabase, user.id)
      );
      let text = '';
      try {
        text = String(JSON.parse(response?.text || '{}').answer || '').trim();
      } catch {
        text = (response?.text || '').trim();
      }
      // Deterministic guard: every dollar figure in the phrasing must
      // exist in the computed facts. One invented number and we fall
      // back to the template answer instead.
      const factNumbers: number[] = [];
      const collect = (v: any) => {
        if (typeof v === 'number') factNumbers.push(v);
        else if (Array.isArray(v)) v.forEach(collect);
        else if (v && typeof v === 'object') Object.values(v).forEach(collect);
      };
      collect(facts);
      const claimed = [...text.matchAll(/\$([0-9][0-9,]*(?:\.[0-9]{1,2})?)/g)].map((m) =>
        Number(m[1].replace(/,/g, ''))
      );
      const invented = claimed.some(
        (n) => !factNumbers.some((f) => Math.abs(f - n) < 0.011)
      );
      if (invented) {
        console.warn('[ask-chat] model cited a number not in facts, using template');
        text = '';
      }
      const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
      return NextResponse.json({
        answer: text || deterministicAnswer(question, facts),
        meta,
        quota,
        ai_used: Boolean(text),
      });
    } catch (error: any) {
      // Quota/busy/key problems should not lose the answer: fall back
      // to the computed template with a friendly note.
      const quota = await getQuotaStatus(supabase, user.id, GEMINI_MODEL_CHAIN);
      return NextResponse.json({
        answer:
          deterministicAnswer(question, facts) +
          `\n\n(${friendlyGeminiError(error)} Showing the computed answer instead.)`,
        meta,
        quota,
        ai_used: false,
      });
    }
  } catch (error: any) {
    console.error('Ask chat error:', error);
    return NextResponse.json({ error: 'Could not answer that. Try again in a minute.' }, { status: 500 });
  }
}
