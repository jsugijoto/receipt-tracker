'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { X, Share2, Copy, Check, Loader2 } from 'lucide-react';

interface Props {
  /** Venmo pay link the QR encodes (pay to creditor, prefilled). */
  href: string;
  title: string;
  subtitle: string;
  onClose: () => void;
}

/**
 * Full-screen QR for in-person settle-up: the other person scans it
 * with their camera and Venmo opens with payee/amount/note prefilled.
 * (Web apps can't do NFC phone-to-phone tap on iOS, QR + share is it.)
 */
export default function VenmoQrModal({ href, title, subtitle, onClose }: Props) {
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    QRCode.toDataURL(href, { width: 640, margin: 2, errorCorrectionLevel: 'M' })
      .then((url) => live && setQr(url))
      .catch(() => live && setQr(null));
    return () => {
      live = false;
    };
  }, [href]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setShareNote('Copy failed, long-press the link below.');
    }
  };

  const share = async () => {
    const data = { title, text: `${title} — ${subtitle}`, url: href };
    if (navigator.share) {
      try {
        await navigator.share(data);
        return;
      } catch {
        // user cancelled or share failed: fall through to copy
      }
    }
    await copy();
  };

  return (
    <div className="fixed inset-0 z-[60] flex flex-col bg-white">
      <div className="flex items-center justify-between px-5 py-4">
        <div>
          <h2 className="text-lg font-bold text-slate-900">{title}</h2>
          <p className="text-xs text-slate-500">{subtitle}</p>
        </div>
        <button
          onClick={onClose}
          className="p-2 rounded-xl hover:bg-slate-100 text-slate-500"
          aria-label="Close QR code"
        >
          <X className="w-6 h-6" />
        </button>
      </div>

      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-10">
        <p className="mb-4 text-center text-sm text-slate-600">
          Scan with your camera to pay on Venmo.
          <br />
          Amount and note are already filled in.
        </p>
        <div className="flex aspect-square w-full max-w-sm items-center justify-center rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
          {qr ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr} alt={`Venmo QR code: ${subtitle}`} className="h-full w-full" />
          ) : (
            <Loader2 className="h-8 w-8 animate-spin text-slate-400" />
          )}
        </div>

        <div className="mt-6 flex w-full max-w-sm gap-2">
          <button
            onClick={share}
            className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-[#008cff] px-4 py-3 text-sm font-bold text-white hover:bg-[#0074d4]"
          >
            <Share2 className="h-4 w-4" /> Share link
          </button>
          <button
            onClick={copy}
            className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-bold text-slate-700 hover:bg-slate-50"
          >
            {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
            {copied ? 'Copied' : 'Copy link'}
          </button>
        </div>
        {shareNote && <p className="mt-2 text-xs text-slate-500">{shareNote}</p>}
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="mt-4 max-w-sm break-all text-center text-[11px] text-slate-400 underline"
        >
          {href}
        </a>
      </div>
    </div>
  );
}
