import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

// Free keep-alive endpoint so Supabase does not pause from
// inactivity. Unauthenticated on purpose (cron ping), so it returns
// only healthy/unhealthy: no counts, no raw backend errors.
export async function GET() {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json({ status: 'error' }, { status: 503 });
    }
    const supabase = createClient(supabaseUrl, supabaseKey);
    const { error } = await supabase
      .from('receipts')
      .select('id', { count: 'exact', head: true });
    if (error && error.code !== 'PGRST116') {
      return NextResponse.json({ status: 'error' }, { status: 503 });
    }
    return NextResponse.json({ status: 'healthy', timestamp: new Date().toISOString() });
  } catch {
    return NextResponse.json({ status: 'error' }, { status: 503 });
  }
}
