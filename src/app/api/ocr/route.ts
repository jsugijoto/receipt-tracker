import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@/lib/supabase/server';
import { friendlyGeminiError } from '@/lib/gemini';
import { extractReceipt } from '@/lib/ocr';
import { makeUsageTracker } from '@/lib/usage';
import { isAllowedUser, NOT_ALLOWED_MESSAGE } from '@/lib/allowlist';

export const maxDuration = 60;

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
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: 'Server configuration error: GEMINI_API_KEY is not set.' },
        { status: 500 }
      );
    }

    const body = await request.json();
    const { imageBase64, mimeType = 'image/jpeg' } = body;

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return NextResponse.json({ error: 'Image data is required.' }, { status: 400 });
    }
    if (!/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/.test(mimeType)) {
      return NextResponse.json({ error: `Unsupported file type: ${mimeType}` }, { status: 400 });
    }
    // Vercel caps request bodies at 4.5 MB; fail with JSON instead of a platform 413 page
    if (imageBase64.length > 4_000_000) {
      return NextResponse.json(
        { error: 'File is too large. Try a smaller photo or PDF (under 3 MB).' },
        { status: 413 }
      );
    }

    const ai = new GoogleGenAI({ apiKey });
    const parsedData = await extractReceipt(ai, imageBase64, mimeType, 'ocr', makeUsageTracker(supabase, user.id));

    return NextResponse.json({ success: true, data: parsedData });
  } catch (error: any) {
    console.error('Gemini OCR Error:', error);
    return NextResponse.json({ error: friendlyGeminiError(error) }, { status: 500 });
  }
}
