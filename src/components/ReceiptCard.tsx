import { Receipt } from '@/lib/types';
import { displayTip } from '@/lib/tip';
import { Calendar, Check, ChevronRight, Folder, ShoppingBag, Sparkles } from 'lucide-react';

interface Props {
  receipt: Receipt;
  onClick: () => void;
  isDuplicate?: boolean;
  collectionName?: string | null;
  /** Bulk-select mode: click toggles selection instead of opening. */
  selectMode?: boolean;
  selected?: boolean;
}

export default function ReceiptCard({
  receipt,
  onClick,
  isDuplicate,
  collectionName,
  selectMode,
  selected,
}: Props) {
  const formattedDate = receipt.transaction_date;
  const formattedTotal = Number(receipt.total_amount).toFixed(2);
  const aiSummary =
    receipt.raw_ocr_json?.ai_decoded?.summary ||
    receipt.raw_ocr_json?.summary ||
    (receipt.notes?.includes('[AI Decoded]:')
      ? receipt.notes.split('[AI Decoded]:')[1]?.trim()
      : null);

  // Dynamic category badge colors
  const getBadgeStyle = (category: string) => {
    switch (category?.toLowerCase()) {
      case 'groceries':
        return 'bg-emerald-50 text-emerald-700 border-emerald-200';
      case 'dining':
        return 'bg-amber-50 text-amber-700 border-amber-200';
      case 'transportation':
        return 'bg-blue-50 text-blue-700 border-blue-200';
      case 'electronics':
        return 'bg-purple-50 text-purple-700 border-purple-200';
      case 'utilities':
        return 'bg-cyan-50 text-cyan-700 border-cyan-200';
      default:
        return 'bg-slate-100 text-slate-700 border-slate-200';
    }
  };

  return (
    <div
      onClick={onClick}
      className={`receipt-card group p-4 bg-white rounded-2xl shadow-sm border hover:shadow-md transition cursor-pointer flex items-center justify-between gap-4 ${
        selectMode && selected
          ? 'border-emerald-500 ring-2 ring-emerald-500/30'
          : 'border-slate-200 hover:border-emerald-300'
      }`}
    >
      <div className="flex items-center gap-3.5 min-w-0">
        {selectMode && (
          <span
            aria-hidden
            className={`w-6 h-6 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${
              selected
                ? 'bg-emerald-600 border-emerald-600 text-white'
                : 'border-slate-300 text-transparent'
            }`}
          >
            <Check className="w-3.5 h-3.5" />
          </span>
        )}
        <div className="w-11 h-11 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-center text-slate-600 group-hover:bg-emerald-50 group-hover:text-emerald-600 group-hover:border-emerald-200 transition flex-shrink-0">
          <ShoppingBag className="w-5 h-5" />
        </div>
        <div className="min-w-0">
          <h4 className="font-semibold text-slate-900 truncate group-hover:text-emerald-700 transition">
            {receipt.vendor_name}
          </h4>
          <div className="flex items-center gap-2 text-xs text-slate-500 mt-0.5">
            <span className="flex items-center gap-1 font-mono tabular-nums">
              <Calendar className="w-3 h-3" />
              {formattedDate}
            </span>
            {isDuplicate && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold border bg-amber-50 text-amber-700 border-amber-300">
                Possible duplicate
              </span>
            )}
            {collectionName && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-medium border bg-emerald-50 text-emerald-700 border-emerald-200 flex items-center gap-1">
                <Folder className="w-3 h-3" />
                {collectionName}
              </span>
            )}
            <span>•</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${getBadgeStyle(
                receipt.category
              )}`}
            >
              {receipt.category}
            </span>
          </div>
          {aiSummary && (
            <p className="text-[11px] text-slate-500 truncate mt-1 flex items-center gap-1">
              <Sparkles className="w-3 h-3 text-purple-500 flex-shrink-0" />
              <span className="truncate">{aiSummary}</span>
            </p>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 flex-shrink-0">
        <div className="text-right">
          <span className="text-base font-bold font-mono tabular-nums text-slate-900">${formattedTotal}</span>
          {displayTip(receipt).amount > 0 && (
            <span className="block text-[11px] text-slate-400 font-mono tabular-nums">
              incl. ${displayTip(receipt).amount.toFixed(2)} tip{displayTip(receipt).inferred ? ' (inferred)' : ''}
            </span>
          )}
        </div>
        <ChevronRight className="w-4 h-4 text-slate-400 group-hover:text-slate-600 group-hover:translate-x-0.5 transition" />
      </div>
    </div>
  );
}
