import type { Metadata, Viewport } from 'next';
import { Analytics } from "@vercel/analytics/next"
import './globals.css';
import Navbar from '@/components/Navbar';

export const metadata: Metadata = {
  title: 'ReceiptTracker — AI OCR Receipt Tracker',
  description: 'Instant receipt capture and itemized expense tracking powered by Gemini Flash and Supabase',
  manifest: '/manifest.json',
  icons: {
    icon: '/icon-192.png',
    apple: '/apple-touch-icon.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'ReceiptTracker',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#1d5c3a',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="bg-slate-50 text-slate-900 min-h-screen flex flex-col antialiased">
        <Navbar />
        {/* Mobile bottom padding clears the tab bar, its safe area, and the
            raised Snap bubble above the bar. */}
        <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 pt-4 sm:pt-6 pb-[calc(7rem+env(safe-area-inset-bottom))] sm:pb-6">
          {children}
        </main>
      </body>
    </html>
  );
}
