'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Receipt, Camera, LogOut, LayoutDashboard, User, BarChart2, ShoppingBag, Settings, MessageCircle } from 'lucide-react';
import { useEffect, useState } from 'react';

export default function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const supabase = createClient();
  const [userEmail, setUserEmail] = useState<string | null>(null);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      setUserEmail(data?.user?.email ?? null);
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      setUserEmail(session?.user?.email ?? null);
    });

    return () => {
      authListener.subscription.unsubscribe();
    };
  }, [supabase]);

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    router.push('/login');
    router.refresh();
  };

  // Hide navbar on login page
  if (pathname === '/login') return null;

  return (
    <>
    <header className="sticky top-0 z-30 bg-[#faf6ec]/90 backdrop-blur-md border-b border-slate-200">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
        {/* Brand */}
        <Link href="/" className="flex items-center gap-2.5 font-bold text-lg text-slate-900 hover:opacity-90">
          <div className="w-9 h-9 rounded-xl bg-emerald-600 flex items-center justify-center text-white shadow-sm">
            <Receipt className="w-5 h-5" />
          </div>
          <span>ReceiptTracker</span>
        </Link>

        {/* Navigation & Actions */}
        <div className="hidden sm:flex items-center gap-3">
          <Link
            href="/"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/'
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <LayoutDashboard className="w-4 h-4" />
            <span className="hidden sm:inline">Dashboard</span>
          </Link>

          <Link
            href="/analytics"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/analytics'
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <BarChart2 className="w-4 h-4" />
            <span className="hidden sm:inline">Analytics</span>
          </Link>

          <Link
            href="/purchases"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/purchases'
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <ShoppingBag className="w-4 h-4" />
            <span className="hidden sm:inline">Purchases</span>
          </Link>

          <Link
            href="/ask"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/ask'
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <MessageCircle className="w-4 h-4" />
            <span className="hidden sm:inline">Ask</span>
          </Link>

          <Link
            href="/settings"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/settings'
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <Settings className="w-4 h-4" />
            <span className="hidden sm:inline">Settings</span>
          </Link>

          <Link
            href="/upload"
            className="flex items-center gap-1.5 px-5 py-3 min-h-11 rounded-full text-sm font-semibold bg-emerald-600 hover:bg-emerald-700 text-white shadow-md transition"
          >
            <Camera className="w-4 h-4" />
            <span>Snap Receipt</span>
          </Link>

          {userEmail && (
            <div className="flex items-center gap-2 pl-2 border-l border-slate-200">
              <div className="hidden md:flex items-center gap-1.5 text-xs text-slate-500 max-w-[160px] truncate" title={userEmail}>
                <User className="w-3.5 h-3.5 flex-shrink-0" />
                <span className="truncate">{userEmail}</span>
              </div>
              <button
                onClick={handleSignOut}
                className="p-2.5 min-h-11 min-w-11 flex items-center justify-center text-slate-400 hover:text-rose-600 rounded-lg hover:bg-slate-100 transition"
                title="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>

        {userEmail && (
          <button
            onClick={handleSignOut}
            className="sm:hidden p-2.5 min-h-11 min-w-11 flex items-center justify-center text-slate-400 hover:text-rose-600 rounded-lg hover:bg-slate-100 transition"
            title="Sign Out"
            aria-label="Sign Out"
          >
            <LogOut className="w-5 h-5" />
          </button>
        )}
      </div>
    </header>

    {/* Mobile floating pill tab bar, detached from the bottom edge.
        Kept outside the backdrop-blur header: backdrop-filter makes an
        ancestor the containing block for fixed descendants, which
        clipped/misplaced this bar. Five tabs so Snap sits dead center
        as a green circle inside the pill, the plain tabs are icon + label. */}
{pathname !== '/ask' && (
      <Link
        href="/ask"
        aria-label="Ask your receipts"
        className="sm:hidden fixed right-4 bottom-[calc(env(safe-area-inset-bottom)+5.75rem)] z-40 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-600 text-white shadow-lg active:bg-emerald-700"
      >
        <MessageCircle className="h-5 w-5" />
      </Link>
    )}
    <nav className="sm:hidden fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] z-40">
        <div className="grid grid-cols-5 items-center rounded-full border border-slate-200 bg-[#faf6ec]/95 px-2 py-2 shadow-[0_10px_30px_rgb(90_74_40/0.22)] backdrop-blur-md">
          {[
            { href: '/', label: 'Home', Icon: LayoutDashboard },
            { href: '/analytics', label: 'Analytics', Icon: BarChart2 },
            { href: '/upload', label: 'Snap', Icon: Camera },
            { href: '/purchases', label: 'Purchases', Icon: ShoppingBag },
            { href: '/settings', label: 'Settings', Icon: Settings },
          ].map(({ href, label, Icon }) =>
            href === '/upload' ? (
              <Link
                key={href}
                href={href}
                aria-label={label}
                className="flex items-center justify-center"
              >
                <span
                  className={`flex h-12 w-12 items-center justify-center rounded-full text-white shadow-md transition ${
                    pathname === href ? 'bg-emerald-700' : 'bg-emerald-600 active:bg-emerald-700'
                  }`}
                >
                  <Icon className="w-5 h-5" />
                </span>
              </Link>
            ) : (
              <Link
                key={href}
                href={href}
                aria-label={label}
                className={`flex flex-col items-center rounded-full py-1.5 text-[11px] leading-[14px] font-medium transition ${
                  pathname === href
                    ? 'bg-emerald-50 text-emerald-700'
                    : 'text-slate-500 active:text-slate-900'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span className="mt-1">{label}</span>
              </Link>
            )
          )}
        </div>
    </nav>
    </>
  );
}
