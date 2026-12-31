import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError, generateContentWithFallback } from '@/lib/gemini';
import { extractReceipt } from '@/lib/ocr';
import { makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';
import {
  parseEml,
  extractMsgText,
  extractReceiptFromEmailText,
  type EmailAttachment,
} from '@/lib/emailImport';

export const maxDuration = 60;

// Email receipt import, free only. Deterministic parse first (no AI
// quota spent on a clean Amazon/DoorDash-style email); Gemini
// Flash-Lite through the shared quota guard only when the total or
// vendor can't be found, or a PDF/image attachment is the real receipt.
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }
    if (!(await isAllowedUser(supabase))) {
      return NextResponse.json({ error: NOT_ALLOWED_MESSAGE }, { status: 403 });
    }

    const body = await request.json();
    const kind = body?.kind;
    const filename = String(body?.filename || '').slice(0, 200);
    let subject = '';
    let from = '';
    let date = '';
    let text = '';
    let attachments: EmailAttachment[] = [];

    if (kind === 'text') {
      text = String(body?.text || '');
      if (text.trim().length < 20) {
        return NextResponse.json({ error: 'Paste the full email text first.' }, { status: 400 });
      }
      if (text.length > 200_000) {
        return NextResponse.json({ error: 'That paste is too large.' }, { status: 413 });
      }
      // Pasted emails often start with From:/Subject:/Date: lines.
      subject = text.match(/^Subject:\s*(.+)$/im)?.[1]?.trim() || '';
      from = text.match(/^From:\s*(.+)$/im)?.[1]?.trim() || '';
      date = text.match(/^Date:\s*(.+)$/im)?.[1]?.trim() || '';
    } else if (kind === 'file') {
      const base64 = String(body?.fileBase64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!base64) return NextResponse.json({ error: 'No file received.' }, { status: 400 });
      if (base64.length > 4_000_000) {
        return NextResponse.json({ error: 'Email file is too large (under 3 MB).' }, { status: 413 });
      }
      const buf = Buffer.from(base64, 'base64');
      const isMsg = buf.length > 4 && buf.readUInt32LE(0) === 0xe011cfd0;
      if (isMsg || filename.toLowerCase().endsWith('.msg')) {
        text = extractMsgText(buf);
        subject = text.match(/Subject[:\s]+(.{3,120})/i)?.[1]?.trim() || '';
        if (text.trim().length < 20) {
          return NextResponse.json(
            { error: "Couldn't read that .msg. Save it as .eml or paste the email text instead." },
            { status: 400 }
          );
        }
      } else {
        const parsed = parseEml(buf.toString('utf8'));
        subject = parsed.subject;
        from = parsed.from;
        date = parsed.date;
        text = parsed.text;
        attachments = parsed.attachments;
        if (!text.trim() && attachments.length === 0) {
          return NextResponse.json(
            { error: "Couldn't find receipt text in that file. Is it a saved .eml email?" },
            { status: 400 }
          );
        }
      }
    } else {
      return NextResponse.json({ error: 'Unknown import type.' }, { status: 400 });
    }

    const { receipt, confident } = extractReceiptFromEmailText(text, { subject, from, date });
    const docAttachment = attachments.find(
      (a) => a.mimeType === 'application/pdf' || /^image\/(jpeg|png|webp)$/.test(a.mimeType)
    );
    let data: any = receipt;
    let method = 'deterministic';
    let warning: string | null = null;

    const apiKey = process.env.GEMINI_API_KEY;
    const tracker = makeUsageTracker(supabase, user.id);

    // Attachment is the real receipt when the body has no total.
    if (!confident && docAttachment && apiKey) {
      try {
        const ai = new GoogleGenAI({ apiKey });
        const ocr = await extractReceipt(ai, docAttachment.base64, docAttachment.mimeType, 'email-attachment', tracker);
        if (Number(ocr.total_amount) > 0) {
          data = { ...ocr, notes: subject ? `Imported from email: ${subject}`.slice(0, 200) : ocr.notes };
          method = 'attachment-ocr';
        }
      } catch (err: any) {
        warning = friendlyGeminiError(err);
      }
    }

    if (method === 'deterministic' && !confident) {
      if (!apiKey) {
        warning = 'AI parsing is not configured, review the fields below.';
      } else {
        try {
          const ai = new GoogleGenAI({ apiKey });
          const response = await generateContentWithFallback(
            ai,
            {
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `Extract the receipt from this email. Subject: ${subject}\nFrom: ${from}\nDate: ${date}\n\n${text.slice(0, 30_000)}\n\nRules: vendor_name is the merchant, transaction_date YYYY-MM-DD, total_amount is the final amount charged, tax_amount only explicitly stated tax, tip_amount only tip/gratuity actually paid. Items are purchased products/services with plain-English names; raw_description is the exact email line. If a field is absent use 0 or an empty list. Category is one of Groceries, Dining, Electronics, Transportation, Utilities, Home & Hardware, Healthcare, Entertainment, Other.`,
                    },
                  ],
                },
              ],
              config: {
                temperature: 0,
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    vendor_name: { type: Type.STRING },
                    transaction_date: { type: Type.STRING },
                    total_amount: { type: Type.NUMBER },
                    subtotal_amount: { type: Type.NUMBER },
                    tax_amount: { type: Type.NUMBER },
                    tip_amount: { type: Type.NUMBER },
                    category: { type: Type.STRING },
                    summary: { type: Type.STRING },
                    items: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          item_description: { type: Type.STRING },
                          raw_description: { type: Type.STRING },
                          quantity: { type: Type.NUMBER },
                          unit_price: { type: Type.NUMBER },
                          total_price: { type: Type.NUMBER },
                          category: { type: Type.STRING },
                        },
                        required: ['item_description', 'total_price'],
                      },
                    },
                  },
                  required: ['vendor_name', 'transaction_date', 'total_amount', 'category', 'items'],
                },
              },
            },
            'email-import',
            tracker
          );
          const parsedAi = JSON.parse(response.text?.trim() || '{}');
          if (Number(parsedAi.total_amount) > 0 || parsedAi.vendor_name) {
            data = {
              ...receipt,
              ...parsedAi,
              tax_amount: Number(parsedAi.tax_amount) || receipt.tax_amount,
              tip_amount: Number(parsedAi.tip_amount) || receipt.tip_amount,
              notes: subject ? `Imported from email: ${subject}`.slice(0, 200) : receipt.notes,
              tip_aware: true,
              items: Array.isArray(parsedAi.items) && parsedAi.items.length ? parsedAi.items : receipt.items,
            };
            method = 'gemini';
          }
        } catch (err: any) {
          // Quota/busy: still return the deterministic partial for review.
          warning = `${friendlyGeminiError(err)} Showing what could be read without AI, review below.`;
        }
      }
    }

    return NextResponse.json({
      success: true,
      data,
      method,
      warning,
      source: {
        subject,
        from,
        date,
        filename: filename || null,
        attachment_names: attachments.map((a) => a.name),
      },
      // Hand the receipt attachment back so the client can store it as
      // the receipt document, same as a PDF upload.
      attachment:
        docAttachment && docAttachment.base64.length <= 3_500_000
          ? { name: docAttachment.name, mimeType: docAttachment.mimeType, base64: docAttachment.base64 }
          : null,
    });
  } catch (error: any) {
    console.error('Email import error:', error);
    return NextResponse.json({ error: friendlyGeminiError(error) }, { status: 500 });
  }
}
