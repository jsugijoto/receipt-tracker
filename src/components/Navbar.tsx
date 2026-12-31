'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Receipt, Camera, LayoutDashboard, BarChart2, ShoppingBag, Settings, MessageCircle } from 'lucide-react';
import AccountSwitcher from '@/components/AccountSwitcher';

export default function Navbar() {
  const pathname = usePathname();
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
                ? 'bg-emerald-700 text-white font-semibold shadow-sm ring-1 ring-emerald-900/40'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <LayoutDashboard className="w-4 h-4" />
            <span className="hidden sm:inline">Dashboard</span>
          </Link>

          <Link
            href="/analytics"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/analytics'
                ? 'bg-emerald-700 text-white font-semibold shadow-sm ring-1 ring-emerald-900/40'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <BarChart2 className="w-4 h-4" />
            <span className="hidden sm:inline">Analytics</span>
          </Link>

          <Link
            href="/purchases"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/purchases'
                ? 'bg-emerald-700 text-white font-semibold shadow-sm ring-1 ring-emerald-900/40'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <ShoppingBag className="w-4 h-4" />
            <span className="hidden sm:inline">Purchases</span>
          </Link>

          <Link
            href="/ask"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/ask'
                ? 'bg-emerald-700 text-white font-semibold shadow-sm ring-1 ring-emerald-900/40'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <MessageCircle className="w-4 h-4" />
            <span className="hidden sm:inline">Ask</span>
          </Link>

          <Link
            href="/settings"
            className={`flex items-center gap-1.5 px-3 py-2.5 min-h-11 rounded-lg text-sm font-medium transition ${
              pathname === '/settings'
                ? 'bg-emerald-700 text-white font-semibold shadow-sm ring-1 ring-emerald-900/40'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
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

          <div className="pl-2 border-l border-slate-200">
            <AccountSwitcher />
          </div>
        </div>

        <div className="sm:hidden">
          <AccountSwitcher compact />
        </div>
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
                aria-current={pathname === href ? 'page' : undefined}
                className="flex items-center justify-center"
              >
                <span
                  className={`flex h-12 w-12 items-center justify-center rounded-full text-white shadow-md transition ${
                    pathname === href ? 'bg-emerald-800 ring-2 ring-emerald-900 ring-offset-2 ring-offset-[#faf6ec]' : 'bg-emerald-600 active:bg-emerald-700'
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
                aria-current={pathname === href ? 'page' : undefined}
                className={`flex flex-col items-center rounded-full py-1.5 text-[11px] leading-[14px] font-medium transition ${
                  pathname === href
                    ? 'bg-emerald-700 text-white font-semibold shadow-sm ring-1 ring-emerald-900/50'
                    : 'text-slate-600 active:text-slate-900 active:bg-slate-100'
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
