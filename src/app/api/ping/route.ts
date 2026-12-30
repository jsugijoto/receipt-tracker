import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

// Free keep-alive endpoint for cron-job.org / UptimeRobot to prevent Supabase from pausing.
// Returns 503 when Supabase is unreachable so monitors actually alert instead of
// reporting healthy while the backend is down/paused.
export async function GET() {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json(
        { status: 'error', message: 'Supabase config missing' },
        { status: 503 }
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    // Lightweight touch to record activity on Supabase
    const { count, error } = await supabase
      .from('receipts')
      .select('*', { count: 'exact', head: true });

    if (error && error.code !== 'PGRST116') {
      return NextResponse.json(
        { status: 'error', error: error.message, timestamp: new Date().toISOString() },
        { status: 503 }
      );
    }

    return NextResponse.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      activeReceiptsCount: count ?? 0,
    });
  } catch (err: any) {
    return NextResponse.json(
      { status: 'error', message: err?.message, timestamp: new Date().toISOString() },
      { status: 503 }
    );
  }
}
