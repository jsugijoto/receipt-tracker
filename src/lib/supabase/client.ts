import { createBrowserClient } from '@supabase/ssr';

export function createClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.supabase.co';
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';

  return createBrowserClient(supabaseUrl, supabaseKey, {
    auth: {
      // Supabase passkeys (Face ID / Touch ID) are experimental and
      // opt-in per client. Discoverable credentials: no email needed.
      experimental: { passkey: true },
    },
  });
}
