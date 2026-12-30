'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Receipt, Camera, LogOut, LayoutDashboard, User, BarChart2, ShoppingBag } from 'lucide-react';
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

    {/* Mobile bottom tab bar. Kept outside the backdrop-blur header:
        backdrop-filter makes an ancestor the containing block for fixed
        descendants, which clipped/misplaced this bar. Snap is a classic
        raised center button: a cream "bubble" (same color as the bar,
        so it reads as a notch bump in the bar) rises above the bar's
        top edge with the green button inside it, ringed by breathing
        room. The plain tabs sit at normal height, all four labels share
        a baseline, and the bubble's bottom edge stops short of the
        Snap label so nothing feels cramped. overflow-visible on the
        nav/grid/link keeps the raised bubble from being clipped. */}
    <nav className="sm:hidden fixed bottom-0 inset-x-0 z-40 overflow-visible bg-[#faf6ec]/95 backdrop-blur-md border-t border-slate-200 pb-safe">
        <div className="grid grid-cols-4 overflow-visible">
          {[
            { href: '/', label: 'Home', Icon: LayoutDashboard },
            { href: '/analytics', label: 'Analytics', Icon: BarChart2 },
            { href: '/purchases', label: 'Purchases', Icon: ShoppingBag },
            { href: '/upload', label: 'Snap', Icon: Camera },
          ].map(({ href, label, Icon }) => (
            <Link
              key={href}
              href={href}
              aria-label={label}
              className={`relative flex flex-col items-center overflow-visible pt-2.5 pb-2 text-[11px] leading-[14px] font-medium transition ${
                pathname === href
                  ? 'text-emerald-700'
                  : 'text-slate-500 active:text-slate-900'
              }`}
            >
              {href === '/upload' ? (
                <>
                  {/* Bubble: 60px cream circle, top 32px above the bar,
                      bottom edge 28px into the bar, 6px clear of the
                      label. Green button is 48px, leaving a 6px ring. */}
                  <span className="absolute left-1/2 top-[-32px] z-10 flex h-[60px] w-[60px] -translate-x-1/2 items-center justify-center rounded-full border border-slate-200 bg-[#faf6ec] shadow-[0_-6px_16px_rgb(90_74_40/0.10)]">
                    <span
                      className={`flex h-12 w-12 items-center justify-center rounded-full text-white shadow-md transition ${
                        pathname === href ? 'bg-emerald-700' : 'bg-emerald-600'
                      }`}
                    >
                      <Icon className="w-5 h-5" />
                    </span>
                  </span>
                  {/* Spacer matching the plain icon height, so the Snap
                      label lines up with the other labels. */}
                  <span className="h-5" aria-hidden="true" />
                </>
              ) : (
                <Icon className="w-5 h-5" />
              )}
              <span className="mt-1">{label}</span>
            </Link>
          ))}
        </div>
    </nav>
    </>
  );
}
