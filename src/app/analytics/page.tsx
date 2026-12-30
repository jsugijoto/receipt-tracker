'use client';

import { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Receipt } from '@/lib/types';
import { displayTip } from '@/lib/tip';
import { getReceiptTags } from '@/lib/receipts';
import ReceiptDetailModal from '@/components/ReceiptDetailModal';
import { fetchCollections, getReceiptCollectionId, type Collection } from '@/lib/collections';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  AreaChart,
  Area,
  PieChart,
  Pie,
  Cell,
  LineChart,
  Line,
  ReferenceLine,
} from 'recharts';
import {
  BarChart3,
  DollarSign,
  TrendingUp,
  Tag,
  Loader2,
  ReceiptText,
  Filter,
  X,
  ChevronLeft,
  ChevronRight,
  Download,
  Search,
  ArrowUpRight,
  ArrowDownRight,
  Store,
  CalendarDays,
  SlidersHorizontal,
  RotateCcw,
  PieChart as PieChartIcon,
  Percent,
  Layers,
  ArrowUpDown,
} from 'lucide-react';

// Earthy palette to match the cream / deep-green receipt-paper theme
const CATEGORY_COLORS = [
  '#1d5c3a', '#c98a2d', '#b4552d', '#5b7a99', '#7a5c8f',
  '#4f9468', '#d9a441', '#8f4f3a', '#3a6b7a', '#a35d7a',
  '#6b7a3a', '#776c55',
];
const CHART = { base: '#1d5c3a', tax: '#d9a441', tip: '#b4552d', grid: '#e7dcc3', axis: '#9a8c6f' };

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function fmt(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function formatDateDisplay(dStr: string): string {
  if (!dStr) return '';
  const parts = dStr.split('-');
  if (parts.length !== 3) return dStr;
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatMonthLabel(ym: string): string {
  const parts = ym.split('-');
  if (parts.length !== 2) return ym;
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function firstOfMonth(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-01`;
}

function lastOfMonth(date = new Date()): string {
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0);
  return `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`;
}

type DatePreset =
  | 'thisMonth'
  | 'lastMonth'
  | 'last30'
  | 'last3'
  | 'last6'
  | 'thisYear'
  | 'lastYear'
  | 'all'
  | 'custom';

type ChartViewMode = 'months' | 'trend' | 'category' | 'cumulative';
type SortOrder = 'newest' | 'oldest' | 'highest' | 'lowest';

export default function AnalyticsPage() {
  const router = useRouter();
  const supabase = createClient();

  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [loading, setLoading] = useState(true);

  // Date Range state
  const [activePreset, setActivePreset] = useState<DatePreset>('thisMonth');
  const [dateFrom, setDateFrom] = useState(firstOfMonth());
  const [dateTo, setDateTo] = useState(todayStr());

  // Filter state
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedVendor, setSelectedVendor] = useState<string>('ALL');
  const [selectedTag, setSelectedTag] = useState<string>('ALL');
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selectedCollection, setSelectedCollection] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [minAmount, setMinAmount] = useState<string>('');
  const [maxAmount, setMaxAmount] = useState<string>('');
  const [showFilters, setShowFilters] = useState(false);
  const [sortOrder, setSortOrder] = useState<SortOrder>('newest');
  const [visibleCount, setVisibleCount] = useState(60);

  // View state
  const [chartView, setChartView] = useState<ChartViewMode>('months');
  const [activeReceipt, setActiveReceipt] = useState<Receipt | null>(null);

  useEffect(() => {
    const init = async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        router.push('/login');
        return;
      }
      const { data, error } = await supabase
        .from('receipts')
        .select('*')
        .order('transaction_date', { ascending: false });
      if (!error && data) setReceipts(data);
      fetchCollections(supabase).then(setCollections);
      setLoading(false);
    };
    init();
  }, [router, supabase]);

  // Set Preset Date Ranges
  const handlePresetSelect = (preset: DatePreset) => {
    setActivePreset(preset);
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = now.getMonth();

    if (preset === 'thisMonth') {
      setDateFrom(firstOfMonth(now));
      setDateTo(todayStr());
    } else if (preset === 'lastMonth') {
      const lastMonthDate = new Date(yyyy, mm - 1, 1);
      setDateFrom(firstOfMonth(lastMonthDate));
      setDateTo(lastOfMonth(lastMonthDate));
    } else if (preset === 'last30') {
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      setDateFrom(thirtyDaysAgo.toISOString().slice(0, 10));
      setDateTo(todayStr());
    } else if (preset === 'last3') {
      const threeMonthsAgo = new Date(yyyy, mm - 2, 1);
      setDateFrom(firstOfMonth(threeMonthsAgo));
      setDateTo(todayStr());
    } else if (preset === 'last6') {
      const sixMonthsAgo = new Date(yyyy, mm - 5, 1);
      setDateFrom(firstOfMonth(sixMonthsAgo));
      setDateTo(todayStr());
    } else if (preset === 'thisYear') {
      setDateFrom(`${yyyy}-01-01`);
      setDateTo(todayStr());
    } else if (preset === 'lastYear') {
      setDateFrom(`${yyyy - 1}-01-01`);
      setDateTo(`${yyyy - 1}-12-31`);
    } else if (preset === 'all') {
      setDateFrom('2020-01-01');
      setDateTo(todayStr());
    }
  };

  // Month navigation step (< and >)
  const stepMonth = (direction: -1 | 1) => {
    setActivePreset('custom');
    const curParts = dateFrom.split('-');
    const curYear = Number(curParts[0]) || new Date().getFullYear();
    const curMonth = (Number(curParts[1]) || 1) - 1;
    const targetDate = new Date(curYear, curMonth + direction, 1);
    setDateFrom(firstOfMonth(targetDate));
    setDateTo(lastOfMonth(targetDate));
  };

  // Unique categories, vendors, and tags across all receipts
  const availableCategories = useMemo(() => {
    const set = new Set<string>();
    receipts.forEach((r) => {
      if (r.category) set.add(r.category.trim());
    });
    return Array.from(set).sort();
  }, [receipts]);

  const availableVendors = useMemo(() => {
    const set = new Set<string>();
    receipts.forEach((r) => {
      if (r.vendor_name) set.add(r.vendor_name.trim());
    });
    return Array.from(set).sort();
  }, [receipts]);

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    receipts.forEach((r) => {
      getReceiptTags(r).forEach((t) => {
        if (t) set.add(t.trim());
      });
    });
    return Array.from(set).sort();
  }, [receipts]);

  // Overall spending per category in current date range (for category pills display)
  const categorySummaryInDateRange = useMemo(() => {
    const map: Record<string, { spend: number; count: number }> = {};
    let totalInRange = 0;

    receipts.forEach((r) => {
      if (r.transaction_date < dateFrom || r.transaction_date > dateTo) return;
      const cat = (r.category || 'General').trim();
      const amt = Number(r.total_amount || 0);
      totalInRange += amt;
      if (!map[cat]) map[cat] = { spend: 0, count: 0 };
      map[cat].spend += amt;
      map[cat].count += 1;
    });

    return { map, totalInRange };
  }, [receipts, dateFrom, dateTo]);

  // Active filters count
  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (selectedCategory !== 'ALL') count++;
    if (selectedVendor !== 'ALL') count++;
    if (selectedTag !== 'ALL') count++;
    if (selectedCollection !== 'ALL') count++;
    if (searchQuery.trim() !== '') count++;
    if (minAmount.trim() !== '') count++;
    if (maxAmount.trim() !== '') count++;
    return count;
  }, [selectedCategory, selectedVendor, selectedTag, selectedCollection, searchQuery, minAmount, maxAmount]);

  const resetAllFilters = () => {
    setSelectedCategory('ALL');
    setSelectedVendor('ALL');
    setSelectedTag('ALL');
    setSelectedCollection('ALL');
    setSearchQuery('');
    setMinAmount('');
    setMaxAmount('');
  };

  // Filtered Receipts based on Date Range + Multi-Filters
  const filteredReceipts = useMemo(() => {
    const minVal = minAmount !== '' ? parseFloat(minAmount) : null;
    const maxVal = maxAmount !== '' ? parseFloat(maxAmount) : null;
    const query = searchQuery.trim().toLowerCase();

    const result = receipts.filter((r) => {
      // Date filter
      if (r.transaction_date < dateFrom || r.transaction_date > dateTo) {
        return false;
      }
      // Category filter
      if (selectedCategory !== 'ALL' && (r.category || 'General').toLowerCase() !== selectedCategory.toLowerCase()) {
        return false;
      }
      // Vendor filter
      if (selectedVendor !== 'ALL' && r.vendor_name.toLowerCase() !== selectedVendor.toLowerCase()) {
        return false;
      }
      // Tag filter
      if (selectedTag !== 'ALL' && !getReceiptTags(r).some((t) => t.toLowerCase() === selectedTag.toLowerCase())) {
        return false;
      }
      // Folder filter
      if (selectedCollection !== 'ALL' && getReceiptCollectionId(r) !== selectedCollection) {
        return false;
      }
      // Amount min/max
      const amt = Number(r.total_amount || 0);
      if (minVal !== null && !isNaN(minVal) && amt < minVal) {
        return false;
      }
      if (maxVal !== null && !isNaN(maxVal) && amt > maxVal) {
        return false;
      }
      // Search query (vendor name, notes, category)
      if (query) {
        const matchesVendor = r.vendor_name?.toLowerCase().includes(query);
        const matchesNotes = r.notes?.toLowerCase().includes(query);
        const matchesCat = r.category?.toLowerCase().includes(query);
        if (!matchesVendor && !matchesNotes && !matchesCat) {
          return false;
        }
      }
      return true;
    });

    // Sorting
    return [...result].sort((a, b) => {
      if (sortOrder === 'newest') return b.transaction_date.localeCompare(a.transaction_date);
      if (sortOrder === 'oldest') return a.transaction_date.localeCompare(b.transaction_date);
      if (sortOrder === 'highest') return Number(b.total_amount || 0) - Number(a.total_amount || 0);
      if (sortOrder === 'lowest') return Number(a.total_amount || 0) - Number(b.total_amount || 0);
      return 0;
    });
  }, [receipts, dateFrom, dateTo, selectedCategory, selectedVendor, selectedTag, selectedCollection, minAmount, maxAmount, searchQuery, sortOrder]);

  // Overall KPI Statistics
  const stats = useMemo(() => {
    const total = filteredReceipts.reduce((s, r) => s + Number(r.total_amount || 0), 0);
    const totalTax = filteredReceipts.reduce((s, r) => s + Number(r.tax_amount || 0), 0);
    const totalTip = filteredReceipts.reduce((s, r) => s + displayTip(r).amount, 0);
    const count = filteredReceipts.length;
    const avg = count > 0 ? total / count : 0;
    const effectiveTaxRate = total > 0 ? (totalTax / total) * 100 : 0;

    // Days spanned
    const start = new Date(dateFrom);
    const end = new Date(dateTo);
    const diffDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1);
    const dailyAvg = total / diffDays;

    const biggest = filteredReceipts.reduce<Receipt | null>(
      (max, r) => (!max || Number(r.total_amount) > Number(max.total_amount) ? r : max),
      null
    );

    return {
      total,
      totalTax,
      totalTip,
      effectiveTaxRate,
      count,
      avg,
      diffDays,
      dailyAvg,
      biggest,
    };
  }, [filteredReceipts, dateFrom, dateTo]);

  // Monthly chart data: last 12 months of context ending at dateTo, honoring
  // category/vendor/tag/search/amount filters but not the date range, so the
  // bar/trend charts stay useful even when the range is a single month.
  const monthlyData = useMemo(() => {
    const minVal = minAmount !== '' ? parseFloat(minAmount) : null;
    const maxVal = maxAmount !== '' ? parseFloat(maxAmount) : null;
    const query = searchQuery.trim().toLowerCase();
    const endParts = dateTo.split('-');
    const end = new Date(Number(endParts[0]) || new Date().getFullYear(), (Number(endParts[1]) || 1) - 1, 1);

    type MonthAgg = { monthKey: string; label: string; shortLabel: string; spend: number; tax: number; tip: number; count: number };
    const map: Record<string, MonthAgg> = {};
    for (let i = 11; i >= 0; i--) {
      const d = new Date(end.getFullYear(), end.getMonth() - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      map[ym] = {
        monthKey: ym,
        label: formatMonthLabel(ym),
        shortLabel: d.toLocaleDateString('en-US', { month: 'short' }),
        spend: 0, tax: 0, tip: 0, count: 0,
      };
    }

    receipts.forEach((r) => {
      const ym = (r.transaction_date || '').slice(0, 7);
      if (!map[ym]) return;
      if (selectedCategory !== 'ALL' && (r.category || 'General').toLowerCase() !== selectedCategory.toLowerCase()) return;
      if (selectedVendor !== 'ALL' && r.vendor_name.toLowerCase() !== selectedVendor.toLowerCase()) return;
      if (selectedTag !== 'ALL' && !getReceiptTags(r).some((t) => t.toLowerCase() === selectedTag.toLowerCase())) return;
      if (selectedCollection !== 'ALL' && getReceiptCollectionId(r) !== selectedCollection) return;
      const amt = Number(r.total_amount || 0);
      if (minVal !== null && !isNaN(minVal) && amt < minVal) return;
      if (maxVal !== null && !isNaN(maxVal) && amt > maxVal) return;
      if (query) {
        const hit = r.vendor_name?.toLowerCase().includes(query) || r.notes?.toLowerCase().includes(query) || r.category?.toLowerCase().includes(query);
        if (!hit) return;
      }
      map[ym].spend += amt;
      map[ym].tax += Number(r.tax_amount || 0);
      map[ym].tip += displayTip(r).amount;
      map[ym].count += 1;
    });

    const sorted = Object.values(map).sort((a, b) => a.monthKey.localeCompare(b.monthKey));
    // Trim leading empty months, keep at least the last 6 for shape
    let first = sorted.findIndex((m) => m.count > 0);
    if (first < 0) first = sorted.length - 6;
    const trimmed = sorted.slice(Math.min(first, sorted.length - 6));

    let runningCumulative = 0;
    return trimmed.map((item, idx) => {
      runningCumulative += item.spend;
      const prev = idx > 0 ? trimmed[idx - 1] : null;
      const momPercent = prev && prev.spend > 0 ? ((item.spend - prev.spend) / prev.spend) * 100 : null;
      const window = trimmed.slice(Math.max(0, idx - 2), idx + 1);
      const movingAvg = window.reduce((a, m) => a + m.spend, 0) / window.length;
      const base = Math.max(0, item.spend - item.tax - item.tip);
      return {
        ...item,
        spend: Number(item.spend.toFixed(2)),
        base: Number(base.toFixed(2)),
        tax: Number(item.tax.toFixed(2)),
        tip: Number(item.tip.toFixed(2)),
        avgTicket: item.count > 0 ? Number((item.spend / item.count).toFixed(2)) : 0,
        cumulative: Number(runningCumulative.toFixed(2)),
        movingAvg: Number(movingAvg.toFixed(2)),
        momPercent: momPercent !== null ? Number(momPercent.toFixed(1)) : null,
      };
    });
  }, [receipts, dateTo, selectedCategory, selectedVendor, selectedTag, selectedCollection, minAmount, maxAmount, searchQuery]);

  const monthlyAvgSpend = useMemo(() => {
    const active = monthlyData.filter((m) => m.count > 0);
    return active.length ? active.reduce((a, m) => a + m.spend, 0) / active.length : 0;
  }, [monthlyData]);

  // Category Breakdown
  const byCategory = useMemo(() => {
    const map: Record<string, { spend: number; count: number }> = {};
    filteredReceipts.forEach((r) => {
      const cat = (r.category || 'General').trim();
      if (!map[cat]) map[cat] = { spend: 0, count: 0 };
      map[cat].spend += Number(r.total_amount || 0);
      map[cat].count += 1;
    });

    const total = Object.values(map).reduce((a, b) => a + b.spend, 0);
    return Object.entries(map)
      .sort((a, b) => b[1].spend - a[1].spend)
      .map(([name, data], idx) => ({
        name,
        value: Number(data.spend.toFixed(2)),
        count: data.count,
        pct: total > 0 ? Math.round((data.spend / total) * 100) : 0,
        color: CATEGORY_COLORS[idx % CATEGORY_COLORS.length],
      }));
  }, [filteredReceipts]);

  // Top Merchants / Vendors Leaderboard
  const topVendors = useMemo(() => {
    const map: Record<string, { spend: number; count: number }> = {};
    filteredReceipts.forEach((r) => {
      const v = (r.vendor_name || 'Unknown').trim();
      if (!map[v]) map[v] = { spend: 0, count: 0 };
      map[v].spend += Number(r.total_amount || 0);
      map[v].count += 1;
    });

    const total = stats.total;
    return Object.entries(map)
      .sort((a, b) => b[1].spend - a[1].spend)
      .slice(0, 7)
      .map(([vendor, data]) => ({
        vendor,
        spend: Number(data.spend.toFixed(2)),
        count: data.count,
        avgTicket: data.count > 0 ? Number((data.spend / data.count).toFixed(2)) : 0,
        pct: total > 0 ? Math.round((data.spend / total) * 100) : 0,
      }));
  }, [filteredReceipts, stats.total]);

  // Day-of-week spending distribution
  const dayOfWeekData = useMemo(() => {
    const counts = [0, 0, 0, 0, 0, 0, 0];
    const amounts = [0, 0, 0, 0, 0, 0, 0];

    filteredReceipts.forEach((r) => {
      const parts = r.transaction_date.split('-');
      if (parts.length === 3) {
        const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        const dayIdx = d.getDay();
        amounts[dayIdx] += Number(r.total_amount || 0);
        counts[dayIdx] += 1;
      }
    });

    return DAY_NAMES.map((name, i) => ({
      day: name,
      spend: Number(amounts[i].toFixed(2)),
      count: counts[i],
    }));
  }, [filteredReceipts]);

  // Tag Spending Breakdown
  const byTag = useMemo(() => {
    const map: Record<string, { spend: number; count: number }> = {};
    filteredReceipts.forEach((r) => {
      getReceiptTags(r).forEach((t) => {
        if (!t) return;
        const tag = t.trim();
        if (!map[tag]) map[tag] = { spend: 0, count: 0 };
        map[tag].spend += Number(r.total_amount || 0);
        map[tag].count += 1;
      });
    });

    return Object.entries(map)
      .sort((a, b) => b[1].spend - a[1].spend)
      .map(([tag, data]) => ({
        tag,
        amount: Number(data.spend.toFixed(2)),
        count: data.count,
        pct: stats.total > 0 ? Math.round((data.spend / stats.total) * 100) : 0,
      }));
  }, [filteredReceipts, stats.total]);

  // Export Filtered Receipts to CSV
  const handleExportCSV = () => {
    if (filteredReceipts.length === 0) return;

    const headers = ['Date', 'Vendor', 'Category', 'Folder', 'Total Amount', 'Tax Amount', 'Tip Amount', 'Tags', 'Notes'];
    const rows = filteredReceipts.map((r) => [
      `"${r.transaction_date || ''}"`,
      `"${(r.vendor_name || '').replace(/"/g, '""')}"`,
      `"${(r.category || '').replace(/"/g, '""')}"`,
      `"${(collections.find((c) => c.id === getReceiptCollectionId(r))?.name || '').replace(/"/g, '""')}"`,
      Number(r.total_amount || 0).toFixed(2),
      Number(r.tax_amount || 0).toFixed(2),
      displayTip(r).amount.toFixed(2),
      `"${getReceiptTags(r).join(', ').replace(/"/g, '""')}"`,
      `"${(r.notes || '').replace(/"/g, '""')}"`,
    ]);

    const csvContent = [headers.join(','), ...rows.map((row) => row.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const catLabel = selectedCategory !== 'ALL' ? `_${selectedCategory.toLowerCase()}` : '';
    link.setAttribute('download', `receipts_analytics${catLabel}_${dateFrom}_to_${dateTo}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Set drill-down to a specific month
  const drillDownMonth = (monthKey: string) => {
    const parts = monthKey.split('-');
    if (parts.length !== 2) return;
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
    setDateFrom(firstOfMonth(d));
    setDateTo(lastOfMonth(d));
    setActivePreset('custom');
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-40 gap-3 text-slate-400">
        <Loader2 className="w-8 h-8 animate-spin text-emerald-600" />
        <p className="text-sm font-medium">Crunching your numbers and receipts…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4 sm:space-y-6 pb-24 px-3 sm:px-4 md:px-6 max-w-6xl mx-auto">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 font-mono tabular-nums flex items-center gap-2">
            <BarChart3 className="w-5 h-5 sm:w-6 sm:h-6 text-emerald-600 flex-shrink-0" />
            Financial & Spending Analytics
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Deep dive into monthly trends, category allocations, vendor frequency, and tax insights.
          </p>
        </div>

        {/* Top actions */}
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <button
            onClick={() => setShowFilters(!showFilters)}
            className={`flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition ${
              showFilters || activeFiltersCount > 0
                ? 'bg-emerald-50 border-emerald-300 text-emerald-700 shadow-xs'
                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>More Filters</span>
            {activeFiltersCount > 0 && (
              <span className="w-4 h-4 rounded-full bg-emerald-600 text-white text-[10px] flex items-center justify-center">
                {activeFiltersCount}
              </span>
            )}
          </button>

          <button
            onClick={handleExportCSV}
            disabled={filteredReceipts.length === 0}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 hover:text-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed transition shadow-xs"
            title="Download CSV export of currently filtered data"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {/* Date Range Selector Box */}
      <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-5 shadow-sm space-y-3 sm:space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-2.5 sm:pb-3">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center flex-shrink-0">
              <CalendarDays className="w-4 h-4" />
            </div>
            <div>
              <p className="text-xs font-bold text-slate-800 uppercase tracking-wider">Date Range Period</p>
              <p className="text-[11px] text-slate-500">
                {formatDateDisplay(dateFrom)} – {formatDateDisplay(dateTo)} ({stats.diffDays} days)
              </p>
            </div>
          </div>

          {/* Month Stepper */}
          <div className="flex items-center gap-1.5 self-start sm:self-auto w-full sm:w-auto justify-between sm:justify-start pt-1 sm:pt-0">
            <button
              onClick={() => stepMonth(-1)}
              className="flex-1 sm:flex-initial px-2.5 py-1.5 text-slate-600 hover:text-emerald-700 hover:bg-slate-100 rounded-lg border border-slate-200 transition text-xs flex items-center justify-center gap-1"
              title="Previous Month"
            >
              <ChevronLeft className="w-4 h-4" />
              <span className="text-[11px]">Prev Month</span>
            </button>
            <button
              onClick={() => stepMonth(1)}
              className="flex-1 sm:flex-initial px-2.5 py-1.5 text-slate-600 hover:text-emerald-700 hover:bg-slate-100 rounded-lg border border-slate-200 transition text-xs flex items-center justify-center gap-1"
              title="Next Month"
            >
              <span className="text-[11px]">Next Month</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Quick Presets - smooth horizontal scroll on mobile */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none -mx-1 px-1">
          <span className="text-[10px] sm:text-[11px] font-semibold text-slate-400 mr-1 uppercase flex-shrink-0">
            Presets:
          </span>
          {[
            { id: 'thisMonth', label: 'This Month' },
            { id: 'lastMonth', label: 'Last Month' },
            { id: 'last30', label: 'Last 30 Days' },
            { id: 'last3', label: 'Last 3 Months' },
            { id: 'last6', label: 'Last 6 Months' },
            { id: 'thisYear', label: 'This Year' },
            { id: 'lastYear', label: 'Last Year' },
            { id: 'all', label: 'All Time' },
          ].map((preset) => {
            const isSelected = activePreset === preset.id;
            return (
              <button
                key={preset.id}
                onClick={() => handlePresetSelect(preset.id as DatePreset)}
                className={`px-3 py-1 rounded-lg text-xs font-medium transition ${
                  isSelected
                    ? 'bg-emerald-600 text-white shadow-xs'
                    : 'bg-slate-50 border border-slate-200 text-slate-600 hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-200'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        {/* Custom Date Pickers */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
              Start Date
            </label>
            <div className="relative">
              <input
                type="date"
                value={dateFrom}
                max={dateTo}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setActivePreset('custom');
                }}
                className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 transition"
              />
            </div>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
              End Date
            </label>
            <div className="relative">
              <input
                type="date"
                value={dateTo}
                min={dateFrom}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setActivePreset('custom');
                }}
                className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 transition"
              />
            </div>
          </div>
        </div>
      </div>

      {/* PROMINENT CATEGORY FILTER PILLS BAR */}
      <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-4 shadow-sm space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-emerald-600 flex-shrink-0" />
            <span className="text-xs font-bold text-slate-800 uppercase tracking-wider">
              Filter by Category
            </span>
          </div>
          {selectedCategory !== 'ALL' && (
            <button
              onClick={() => setSelectedCategory('ALL')}
              className="text-xs text-rose-600 hover:text-rose-700 font-medium flex items-center gap-1 hover:underline"
            >
              <X className="w-3 h-3" /> Clear filter
            </button>
          )}
        </div>

        {/* Horizontal Category Chips with edge-to-edge mobile scroll */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none -mx-3.5 px-3.5 sm:mx-0 sm:px-0 pt-0.5">
          <button
            onClick={() => setSelectedCategory('ALL')}
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition whitespace-nowrap flex items-center gap-1.5 flex-shrink-0 min-h-[36px] ${
              selectedCategory === 'ALL'
                ? 'bg-slate-900 text-white shadow-sm'
                : 'bg-slate-50 border border-slate-200 text-slate-700 hover:bg-slate-100'
            }`}
          >
            <span>All Categories</span>
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                selectedCategory === 'ALL' ? 'bg-slate-800 text-emerald-300' : 'bg-slate-200 text-slate-600'
              }`}
            >
              {fmt(categorySummaryInDateRange.totalInRange)}
            </span>
          </button>

          {availableCategories.map((cat) => {
            const data = categorySummaryInDateRange.map[cat] || { spend: 0, count: 0 };
            const isSelected = selectedCategory.toLowerCase() === cat.toLowerCase();
            return (
              <button
                key={cat}
                onClick={() => setSelectedCategory(isSelected ? 'ALL' : cat)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition whitespace-nowrap flex items-center gap-1.5 flex-shrink-0 min-h-[36px] ${
                  isSelected
                    ? 'bg-emerald-600 text-white shadow-sm ring-2 ring-emerald-600/30'
                    : 'bg-slate-50 border border-slate-200 text-slate-700 hover:bg-emerald-50 hover:border-emerald-200'
                }`}
              >
                <span>{cat}</span>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                    isSelected ? 'bg-emerald-700 text-emerald-100' : 'bg-slate-200 text-slate-600'
                  }`}
                >
                  {fmt(data.spend)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* CATEGORY FOCUS BANNER */}
      {selectedCategory !== 'ALL' && (
        <div className="bg-gradient-to-r from-emerald-50 to-teal-50 border border-emerald-200 rounded-2xl p-3.5 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 shadow-xs animate-in fade-in duration-200">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-bold text-sm shadow-sm flex-shrink-0">
              <Layers className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold text-emerald-800 uppercase tracking-wider">
                  Category Selected
                </span>
                <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-200/80 text-emerald-900 border border-emerald-300/50">
                  {selectedCategory}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-700 mt-1">
                You spent <span className="font-bold text-slate-900">{fmt(stats.total)}</span> across{' '}
                <span className="font-bold text-slate-900">{stats.count} receipt{stats.count !== 1 ? 's' : ''}</span> in{' '}
                <span className="font-semibold text-emerald-900">{selectedCategory}</span> for this date period.
              </p>
            </div>
          </div>

          <button
            onClick={() => setSelectedCategory('ALL')}
            className="self-stretch sm:self-auto px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-xl hover:bg-slate-50 hover:text-rose-600 transition flex items-center justify-center gap-1.5 shadow-xs"
          >
            <X className="w-3.5 h-3.5" />
            <span>Show All Categories</span>
          </button>
        </div>
      )}

      {/* Expandable Multi-Filter Panel */}
      {showFilters && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-sm space-y-4 animate-in fade-in duration-200">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-emerald-600" /> Granular Filters
            </h3>
            {activeFiltersCount > 0 && (
              <button
                onClick={resetAllFilters}
                className="text-xs text-rose-600 hover:text-rose-700 font-medium flex items-center gap-1 hover:underline"
              >
                <RotateCcw className="w-3 h-3" /> Reset all filters
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
            {/* Category Filter */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Category
              </label>
              <select
                value={selectedCategory}
                onChange={(e) => setSelectedCategory(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 text-slate-700"
              >
                <option value="ALL">All Categories</option>
                {availableCategories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            {/* Vendor Filter */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Merchant / Store
              </label>
              <select
                value={selectedVendor}
                onChange={(e) => setSelectedVendor(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 text-slate-700"
              >
                <option value="ALL">All Merchants</option>
                {availableVendors.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>

            {/* Folder Filter */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Folder
              </label>
              <select
                value={selectedCollection}
                onChange={(e) => setSelectedCollection(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 text-slate-700"
              >
                <option value="ALL">All Folders</option>
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Tag Filter */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Custom Tag
              </label>
              <select
                value={selectedTag}
                onChange={(e) => setSelectedTag(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 text-slate-700"
              >
                <option value="ALL">All Tags</option>
                {availableTags.map((t) => (
                  <option key={t} value={t}>
                    #{t}
                  </option>
                ))}
              </select>
            </div>

            {/* Search query */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Keyword / Notes
              </label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-400" />
                <input
                  type="text"
                  placeholder="Search receipt notes..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full pl-8 pr-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 text-slate-700"
                />
              </div>
            </div>
          </div>

          {/* Amount range filters */}
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Amount Range:</span>
            <div className="flex items-center gap-2">
              <div className="relative w-28">
                <span className="absolute left-2.5 top-2 text-xs text-slate-400">$</span>
                <input
                  type="number"
                  placeholder="Min"
                  value={minAmount}
                  onChange={(e) => setMinAmount(e.target.value)}
                  className="w-full pl-6 pr-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                />
              </div>
              <span className="text-slate-400 text-xs">to</span>
              <div className="relative w-28">
                <span className="absolute left-2.5 top-2 text-xs text-slate-400">$</span>
                <input
                  type="number"
                  placeholder="Max"
                  value={maxAmount}
                  onChange={(e) => setMaxAmount(e.target.value)}
                  className="w-full pl-6 pr-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
                />
              </div>
            </div>

            {/* Quick Filter Badges */}
            {activeFiltersCount > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                {selectedCategory !== 'ALL' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                    Category: {selectedCategory}
                    <X className="w-3 h-3 cursor-pointer hover:text-rose-600" onClick={() => setSelectedCategory('ALL')} />
                  </span>
                )}
                {selectedVendor !== 'ALL' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">
                    Vendor: {selectedVendor}
                    <X className="w-3 h-3 cursor-pointer hover:text-rose-600" onClick={() => setSelectedVendor('ALL')} />
                  </span>
                )}
                {selectedTag !== 'ALL' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200">
                    Tag: #{selectedTag}
                    <X className="w-3 h-3 cursor-pointer hover:text-rose-600" onClick={() => setSelectedTag('ALL')} />
                  </span>
                )}
                {searchQuery && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                    Query: "{searchQuery}"
                    <X className="w-3 h-3 cursor-pointer hover:text-rose-600" onClick={() => setSearchQuery('')} />
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* KPI Cards Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3.5">
        <div className="bg-white border border-slate-200 rounded-2xl p-3 sm:p-4 shadow-sm flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
              <DollarSign className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" /> Total Spent
            </span>
            <span className="text-[9px] sm:text-[10px] font-semibold px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded-full">
              {stats.count} rcpts
            </span>
          </div>
          <p className="text-xl sm:text-2xl lg:text-3xl font-bold text-emerald-600 mt-1.5 sm:mt-2 truncate">{fmt(stats.total)}</p>
          <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 sm:mt-1 truncate">Avg {fmt(stats.dailyAvg)} / day</p>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-3 sm:p-4 shadow-sm flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5 text-blue-600 flex-shrink-0" /> Avg Ticket
            </span>
            <span className="text-[9px] sm:text-[10px] font-semibold px-1.5 py-0.5 bg-blue-50 text-blue-700 rounded-full">
              Average
            </span>
          </div>
          <p className="text-xl sm:text-2xl lg:text-3xl font-bold text-slate-900 font-mono tabular-nums mt-1.5 sm:mt-2 truncate">{fmt(stats.avg)}</p>
          <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 sm:mt-1 truncate">
            {stats.count > 0 ? `${stats.count} purchases` : 'No purchases'}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-3 sm:p-4 shadow-sm flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
              <Percent className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" /> Tax Paid
            </span>
            <span className="text-[9px] sm:text-[10px] font-semibold px-1.5 py-0.5 bg-amber-50 text-amber-700 rounded-full">
              {stats.effectiveTaxRate.toFixed(1)}%
            </span>
          </div>
          <p className="text-xl sm:text-2xl lg:text-3xl font-bold text-slate-900 font-mono tabular-nums mt-1.5 sm:mt-2 truncate">{fmt(stats.totalTax)}</p>
          <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 sm:mt-1 truncate">Tax liability · Tips paid {fmt(stats.totalTip)}</p>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-3 sm:p-4 shadow-sm flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
              <Store className="w-3.5 h-3.5 text-purple-600 flex-shrink-0" /> Largest Spend
            </span>
            {stats.biggest && (
              <span className="text-[9px] sm:text-[10px] font-semibold px-1.5 py-0.5 bg-purple-50 text-purple-700 rounded-full truncate max-w-[70px] sm:max-w-[90px]">
                {stats.biggest.vendor_name}
              </span>
            )}
          </div>
          <p className="text-xl sm:text-2xl lg:text-3xl font-bold text-slate-900 font-mono tabular-nums mt-1.5 sm:mt-2 truncate">
            {stats.biggest ? fmt(Number(stats.biggest.total_amount)) : '$0.00'}
          </p>
          <p className="text-[10px] sm:text-[11px] text-slate-400 mt-0.5 sm:mt-1 truncate">
            {stats.biggest ? `${stats.biggest.vendor_name} (${stats.biggest.transaction_date})` : 'None recorded'}
          </p>
        </div>
      </div>

      {filteredReceipts.length === 0 ? (
        <div className="py-16 sm:py-20 text-center bg-white rounded-3xl border border-dashed border-slate-200 p-6 sm:p-8">
          <ReceiptText className="w-10 h-10 sm:w-12 sm:h-12 text-slate-300 mx-auto mb-3" />
          <h3 className="font-bold text-slate-800 text-base">No Receipts Match This Filter</h3>
          <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
            We couldn't find any receipts for {selectedCategory !== 'ALL' ? `category "${selectedCategory}"` : 'this filter'}{' '}
            within {dateFrom} to {dateTo}.
          </p>
          <div className="mt-5 flex items-center justify-center gap-3">
            <button
              onClick={resetAllFilters}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-xl shadow transition"
            >
              Reset All Filters
            </button>
            <button
              onClick={() => handlePresetSelect('all')}
              className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl transition"
            >
              View All Time
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* MONTHLY ANALYTICS & TRENDS SECTION */}
          <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-5 shadow-sm space-y-3.5 sm:space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-emerald-600 flex-shrink-0" /> Monthly Spending Trends & Analytics
                </h2>
                <p className="text-[11px] sm:text-xs text-slate-500 mt-0.5">
                  Last 12 months stacked base + tax + tip, trend line, and category split
                  {selectedCategory !== 'ALL' ? ` for "${selectedCategory}"` : ''}
                </p>
              </div>

              {/* Toggle: monthly bars / trend line / category donut / cumulative */}
              <div className="grid grid-cols-4 sm:flex items-center gap-1 bg-slate-100 p-1 rounded-xl w-full sm:w-auto text-center">
                {([
                  { id: 'months', label: 'Months' },
                  { id: 'trend', label: 'Trend' },
                  { id: 'category', label: 'Category' },
                  { id: 'cumulative', label: 'Total' },
                ] as { id: ChartViewMode; label: string }[]).map((v) => (
                  <button
                    key={v.id}
                    onClick={() => setChartView(v.id)}
                    className={`px-2 sm:px-3 py-1.5 sm:py-1 rounded-lg text-[11px] sm:text-xs font-medium transition ${
                      chartView === v.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {v.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Main chart: months / trend / category / cumulative */}
            <div className="w-full h-60 sm:h-72 pt-1 sm:pt-2">
              <ResponsiveContainer width="100%" height="100%">
                {chartView === 'category' ? (
                  <PieChart>
                    <Pie
                      data={byCategory}
                      cx="50%" cy="50%"
                      innerRadius={55} outerRadius={92}
                      paddingAngle={2}
                      dataKey="value" nameKey="name"
                      onClick={(entry: any) => { if (entry?.name) setSelectedCategory(entry.name); }}
                      className="cursor-pointer"
                    >
                      {byCategory.map((entry, idx) => (
                        <Cell key={idx} fill={entry.color} stroke="#fffdf6" strokeWidth={2} />
                      ))}
                    </Pie>
                    <Tooltip content={({ active, payload }) => {
                      if (active && payload?.length) {
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-slate-200 shadow-lg rounded-xl p-3 text-xs">
                            <p className="font-bold text-slate-900">{d.name}</p>
                            <p className="text-emerald-600 font-semibold">{fmt(d.value)} · {d.pct}%</p>
                            <p className="text-slate-500">{d.count} receipts · tap to filter</p>
                          </div>
                        );
                      }
                      return null;
                    }} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                  </PieChart>
                ) : chartView === 'trend' ? (
                  <LineChart data={monthlyData} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={CHART.grid} />
                    <XAxis dataKey="shortLabel" stroke={CHART.axis} fontSize={11} tickLine={false} interval="preserveStartEnd" />
                    <YAxis stroke={CHART.axis} fontSize={11} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v}`} />
                    <Tooltip content={({ active, payload }) => {
                      if (active && payload?.length) {
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-slate-200 shadow-lg rounded-xl p-3 text-xs">
                            <p className="font-bold text-slate-900 mb-1">{d.label}</p>
                            <p className="text-emerald-600 font-semibold">Spend: {fmt(d.spend)}</p>
                            <p className="text-slate-500">3-mo avg: {fmt(d.movingAvg)}</p>
                            <p className="text-slate-500">{d.count} receipts · tax {fmt(d.tax)} · tip {fmt(d.tip)}</p>
                          </div>
                        );
                      }
                      return null;
                    }} />
                    <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />
                    {monthlyAvgSpend > 0 && (
                      <ReferenceLine y={monthlyAvgSpend} stroke={CHART.tax} strokeDasharray="5 5"
                        label={{ value: `avg ${fmt(monthlyAvgSpend)}`, fontSize: 10, fill: '#776c55', position: 'insideTopRight' }} />
                    )}
                    <Line type="monotone" dataKey="spend" name="Monthly spend" stroke={CHART.base} strokeWidth={2.5}
                      dot={{ r: 3, fill: CHART.base }} activeDot={{ r: 5 }} />
                    <Line type="monotone" dataKey="movingAvg" name="3-month average" stroke={CHART.tip} strokeWidth={2}
                      strokeDasharray="6 4" dot={false} />
                  </LineChart>
                ) : chartView === 'cumulative' ? (
                  <AreaChart data={monthlyData} margin={{ top: 10, right: 5, left: -10, bottom: 0 }}>
                    <defs>
                      <linearGradient id="colorCumulative" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={CHART.base} stopOpacity={0.35} />
                        <stop offset="95%" stopColor={CHART.base} stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={CHART.grid} />
                    <XAxis dataKey="shortLabel" stroke={CHART.axis} fontSize={11} tickLine={false} interval="preserveStartEnd" />
                    <YAxis stroke={CHART.axis} fontSize={11} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v}`} />
                    <Tooltip content={({ active, payload }) => {
                      if (active && payload?.length) {
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-slate-200 shadow-lg rounded-xl p-3 text-xs">
                            <p className="font-bold text-slate-900 mb-1">{d.label}</p>
                            <p className="text-emerald-600 font-semibold">Cumulative: {fmt(d.cumulative)}</p>
                            <p className="text-slate-500">Month spend: {fmt(d.spend)}</p>
                          </div>
                        );
                      }
                      return null;
                    }} />
                    <Area type="monotone" dataKey="cumulative" name="Cumulative spend" stroke={CHART.base}
                      strokeWidth={2.5} fillOpacity={1} fill="url(#colorCumulative)" />
                  </AreaChart>
                ) : (
                  <BarChart data={monthlyData} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}
                    onClick={(state: any) => { const m = state?.activePayload?.[0]?.payload; if (m?.monthKey) drillDownMonth(m.monthKey); }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={CHART.grid} />
                    <XAxis dataKey="shortLabel" stroke={CHART.axis} fontSize={11} tickLine={false} interval="preserveStartEnd" />
                    <YAxis stroke={CHART.axis} fontSize={11} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v}`} />
                    <Tooltip cursor={{ fill: '#f3ecdb' }} content={({ active, payload }) => {
                      if (active && payload?.length) {
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-slate-200 shadow-lg rounded-xl p-3 text-xs">
                            <p className="font-bold text-slate-900 mb-1">{d.label}</p>
                            <p className="text-emerald-600 font-semibold">Total: {fmt(d.spend)}</p>
                            <p className="text-slate-500">Base {fmt(d.base)} · Tax {fmt(d.tax)} · Tip {fmt(d.tip)}</p>
                            <p className="text-slate-500">{d.count} receipts · avg {fmt(d.avgTicket)}</p>
                            {d.momPercent !== null && (
                              <p className={`mt-1 font-semibold ${d.momPercent > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                                {d.momPercent > 0 ? '+' : ''}{d.momPercent}% vs prior month
                              </p>
                            )}
                            <p className="text-[10px] text-emerald-600 mt-1 font-medium">Tap bar to zoom into month</p>
                          </div>
                        );
                      }
                      return null;
                    }} />
                    <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />
                    <Bar dataKey="base" name="Base" stackId="spend" fill={CHART.base} />
                    <Bar dataKey="tax" name="Tax" stackId="spend" fill={CHART.tax} />
                    <Bar dataKey="tip" name="Tip" stackId="spend" fill={CHART.tip} radius={[4, 4, 0, 0]} />
                  </BarChart>
                )}
              </ResponsiveContainer>
            </div>

            {/* Base / tax / tip breakdown for the selected period */}
            <div className="grid grid-cols-3 gap-2 text-center">
              {[
                { label: 'Base', value: Math.max(0, stats.total - stats.totalTax - stats.totalTip), color: CHART.base },
                { label: 'Tax', value: stats.totalTax, color: CHART.tax },
                { label: 'Tips', value: stats.totalTip, color: CHART.tip },
              ].map((x) => (
                <div key={x.label} className="rounded-xl bg-slate-50 border border-slate-100 px-2 py-2">
                  <p className="text-[10px] font-bold uppercase tracking-wider" style={{ color: x.color }}>{x.label}</p>
                  <p className="text-sm sm:text-base font-bold text-slate-900 font-mono tabular-nums">{fmt(x.value)}</p>
                  <p className="text-[10px] text-slate-400">{stats.total > 0 ? Math.round((x.value / stats.total) * 100) : 0}% of {fmt(stats.total)}</p>
                </div>
              ))}
            </div>

            {/* Monthly Analytics Cards */}
            {monthlyData.length > 0 && (
              <div className="border-t border-slate-100 pt-4">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Month-over-Month Breakdown ({monthlyData.length} months)
                  </h3>
                  <span className="text-[11px] text-slate-400">Click any month to zoom</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2.5">
                  {monthlyData.map((m) => (
                    <div
                      key={m.monthKey}
                      onClick={() => drillDownMonth(m.monthKey)}
                      className="p-3 rounded-xl border border-slate-100 bg-slate-50 hover:bg-emerald-50/60 hover:border-emerald-200 cursor-pointer transition flex flex-col justify-between group"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-800 group-hover:text-emerald-700">
                          {m.label}
                        </span>
                        {m.momPercent !== null ? (
                          <span
                            className={`inline-flex items-center text-[10px] font-bold px-1.5 py-0.5 rounded-md ${
                              m.momPercent > 0
                                ? 'bg-rose-50 text-rose-600'
                                : 'bg-emerald-100 text-emerald-700'
                            }`}
                          >
                            {m.momPercent > 0 ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
                            {Math.abs(m.momPercent)}%
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-400">Base</span>
                        )}
                      </div>

                      <div className="mt-2 flex items-baseline justify-between">
                        <p className="text-lg font-bold text-slate-900">{fmt(m.spend)}</p>
                        <p className="text-[11px] text-slate-500">{m.count} receipts</p>
                      </div>

                      <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                        <span>Avg: {fmt(m.avgTicket)}</span>
                        <span>Tax {fmt(m.tax)} · Tip {fmt(m.tip)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* TWO COLUMN GRID: CATEGORY BREAKDOWN & TOP MERCHANTS */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-5">
            {/* Category Donut & Breakdown */}
            <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-5 shadow-sm flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between mb-2 sm:mb-3">
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <PieChartIcon className="w-4 h-4 text-emerald-600 flex-shrink-0" /> Spending by Category
                  </h2>
                  <span className="text-[11px] sm:text-xs text-slate-500 font-medium">{byCategory.length} categories</span>
                </div>

                {/* Donut Chart */}
                <div className="w-full h-52 sm:h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={byCategory}
                        cx="50%"
                        cy="50%"
                        innerRadius={50}
                        outerRadius={80}
                        paddingAngle={2}
                        dataKey="value"
                        nameKey="name"
                        onClick={(entry: any) => {
                          if (entry && entry.name) {
                            setSelectedCategory(entry.name);
                          }
                        }}
                        className="cursor-pointer"
                      >
                        {byCategory.map((entry, idx) => (
                          <Cell key={idx} fill={entry.color} stroke="#fffdf6" strokeWidth={2} />
                        ))}
                      </Pie>
                      <Tooltip
                        content={({ active, payload }) => {
                          if (active && payload && payload.length) {
                            const d = payload[0].payload;
                            return (
                              <div className="bg-white border border-slate-200 shadow-lg rounded-xl p-2.5 sm:p-3 text-xs">
                                <p className="font-bold text-slate-900">{d.name}</p>
                                <p className="text-emerald-600 font-semibold">{fmt(d.value)}</p>
                                <p className="text-slate-500">
                                  {d.pct}% of total ({d.count} rcpts)
                                </p>
                                <p className="text-[10px] text-emerald-600 mt-1 font-medium">Click to filter category</p>
                              </div>
                            );
                          }
                          return null;
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* Category Progress List with Click-To-Filter */}
              <div className="space-y-1.5 sm:space-y-2 mt-2 sm:mt-3 pt-3 border-t border-slate-100 max-h-56 overflow-y-auto pr-1">
                {byCategory.map((cat) => {
                  const isFiltered = selectedCategory.toLowerCase() === cat.name.toLowerCase();
                  return (
                    <div
                      key={cat.name}
                      onClick={() => setSelectedCategory(isFiltered ? 'ALL' : cat.name)}
                      className={`p-2 rounded-xl transition cursor-pointer ${
                        isFiltered
                          ? 'bg-emerald-50 border border-emerald-300'
                          : 'hover:bg-slate-50'
                      }`}
                      title={`Click to filter by ${cat.name}`}
                    >
                      <div className="flex items-center justify-between text-xs mb-1">
                        <span className="flex items-center gap-1.5 font-semibold text-slate-800 truncate max-w-[170px] sm:max-w-xs">
                          <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: cat.color }} />
                          <span className="truncate">{cat.name}</span>
                          <span className="text-slate-400 text-[10px] font-normal flex-shrink-0">({cat.count})</span>
                        </span>
                        <div className="flex items-center gap-2 flex-shrink-0">
                          <span className="font-bold text-slate-900">{fmt(cat.value)}</span>
                          <span className="text-[10px] text-slate-500 w-7 text-right">{cat.pct}%</span>
                        </div>
                      </div>
                      <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all duration-300"
                          style={{ width: `${cat.pct}%`, background: cat.color }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Top Merchants Leaderboard */}
            <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-5 shadow-sm flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between mb-2 sm:mb-3">
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Store className="w-4 h-4 text-emerald-600 flex-shrink-0" /> Top Merchants & Stores
                  </h2>
                  <span className="text-[11px] sm:text-xs text-slate-500 font-medium">Ranked by spend</span>
                </div>

                <div className="space-y-2 sm:space-y-2.5 mt-2">
                  {topVendors.length === 0 ? (
                    <p className="text-xs text-slate-400 py-10 text-center">No merchant data available</p>
                  ) : (
                    topVendors.map((v, i) => (
                      <div
                        key={v.vendor}
                        onClick={() => {
                          setSelectedVendor(v.vendor);
                          setShowFilters(true);
                        }}
                        className="p-2.5 sm:p-3 bg-slate-50 hover:bg-slate-100 rounded-xl transition cursor-pointer flex items-center justify-between group"
                      >
                        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
                          <span className="w-5 h-5 sm:w-6 sm:h-6 rounded-lg bg-white border border-slate-200 font-bold text-[10px] sm:text-xs text-slate-600 flex items-center justify-center flex-shrink-0">
                            #{i + 1}
                          </span>
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-slate-800 group-hover:text-emerald-700 truncate max-w-[120px] xs:max-w-[160px] sm:max-w-[200px]">
                              {v.vendor}
                            </p>
                            <p className="text-[10px] text-slate-400 truncate">
                              {v.count} visits • Avg {fmt(v.avgTicket)}
                            </p>
                          </div>
                        </div>

                        <div className="text-right flex-shrink-0 ml-2">
                          <p className="text-xs sm:text-sm font-bold text-slate-900">{fmt(v.spend)}</p>
                          <p className="text-[9px] sm:text-[10px] text-slate-400">{v.pct}% of period</p>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Day of Week Spend Pattern */}
              <div className="mt-3.5 pt-3.5 border-t border-slate-100">
                <p className="text-[10px] sm:text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
                  Day of Week Spending Pattern
                </p>
                <div className="grid grid-cols-7 gap-1 text-center">
                  {dayOfWeekData.map((d) => (
                    <div key={d.day} className="p-1 sm:p-2 bg-slate-50 rounded-lg min-h-[50px] flex flex-col justify-between">
                      <p className="text-[9px] sm:text-[10px] font-bold text-slate-500">{d.day}</p>
                      <p className="text-[10px] sm:text-xs font-semibold text-slate-900 mt-0.5 sm:mt-1 truncate">{fmt(d.spend)}</p>
                      <p className="text-[8px] sm:text-[9px] text-slate-400 mt-0.5 truncate">{d.count} rcpts</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* SECONDARY ROW: TAGS BREAKDOWN & COMPLETE FILTERED RECEIPTS LIST */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-5">
            {/* Custom Tag Breakdown */}
            <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-5 shadow-sm lg:col-span-1">
              <h2 className="text-sm font-bold text-slate-900 mb-2 sm:mb-3 flex items-center gap-2">
                <Tag className="w-4 h-4 text-emerald-600 flex-shrink-0" /> Spending by Custom Tag
              </h2>
              {byTag.length === 0 ? (
                <div className="py-10 text-center text-slate-400">
                  <Tag className="w-7 h-7 sm:w-8 sm:h-8 text-slate-300 mx-auto mb-2" />
                  <p className="text-xs">No receipts with tags in this selection</p>
                  <p className="text-[10px] text-slate-400 mt-0.5">Tag receipts with #business, #dining, etc.</p>
                </div>
              ) : (
                <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                  {byTag.map(({ tag, amount, count, pct }) => (
                    <div
                      key={tag}
                      onClick={() => {
                        setSelectedTag(tag);
                        setShowFilters(true);
                      }}
                      className="p-2.5 rounded-xl bg-slate-50 hover:bg-emerald-50/50 cursor-pointer transition"
                    >
                      <div className="flex items-center justify-between text-xs mb-1">
                        <span className="font-semibold text-slate-800 flex items-center gap-1 truncate max-w-[160px]">
                          <span className="text-emerald-600">#</span>
                          <span className="truncate">{tag}</span>
                          <span className="text-[10px] text-slate-400 font-normal flex-shrink-0">({count})</span>
                        </span>
                        <span className="font-bold text-slate-900 flex-shrink-0">{fmt(amount)}</span>
                      </div>
                      <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Complete Filtered Receipts Listing (Dedicated Category View) */}
            <div className="bg-white border border-slate-200 rounded-2xl p-3.5 sm:p-5 shadow-sm lg:col-span-2 flex flex-col justify-between">
              <div>
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 mb-3">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                      <ReceiptText className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                      {selectedCategory !== 'ALL'
                        ? `Receipts in "${selectedCategory}" (${filteredReceipts.length})`
                        : `All Receipts in Period (${filteredReceipts.length})`}
                    </h2>
                    <p className="text-[10px] sm:text-[11px] text-slate-400">
                      Totaling <span className="font-semibold text-emerald-600">{fmt(stats.total)}</span> • Click any receipt to inspect
                    </p>
                  </div>

                  {/* Sort Order Selector */}
                  <div className="flex items-center justify-between sm:justify-start gap-1.5 w-full sm:w-auto self-start sm:self-auto">
                    <span className="text-[10px] font-semibold text-slate-400 uppercase sm:hidden">Sort:</span>
                    <div className="flex items-center gap-1.5">
                      <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                      <select
                        value={sortOrder}
                        onChange={(e) => setSortOrder(e.target.value as SortOrder)}
                        className="text-xs bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1 text-slate-700 outline-none focus:ring-1 focus:ring-emerald-500"
                      >
                        <option value="newest">Newest First</option>
                        <option value="oldest">Oldest First</option>
                        <option value="highest">Highest Amount</option>
                        <option value="lowest">Lowest Amount</option>
                      </select>
                    </div>
                  </div>
                </div>

                <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                  {filteredReceipts.slice(0, visibleCount).map((r) => (
                    <div
                      key={r.id}
                      onClick={() => setActiveReceipt(r)}
                      className="p-2.5 sm:p-3 rounded-xl border border-slate-100 hover:border-emerald-300 hover:bg-emerald-50/30 cursor-pointer transition flex items-center justify-between group"
                    >
                      <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
                        <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center font-bold text-xs flex-shrink-0 group-hover:bg-emerald-600 group-hover:text-white transition">
                          {r.vendor_name ? r.vendor_name.charAt(0).toUpperCase() : 'R'}
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs sm:text-sm font-bold text-slate-900 group-hover:text-emerald-700 transition truncate max-w-[130px] xs:max-w-[180px] sm:max-w-xs">
                            {r.vendor_name}
                          </p>
                          <div className="flex flex-wrap items-center gap-1 text-[10px] text-slate-400 mt-0.5">
                            <span>{r.transaction_date}</span>
                            <span>•</span>
                            <span className="font-medium text-slate-600 truncate max-w-[90px]">{r.category || 'General'}</span>
                            {getReceiptTags(r).length > 0 && (
                              <>
                                <span>•</span>
                                <span className="text-emerald-600 truncate max-w-[80px]">#{getReceiptTags(r).join(', #')}</span>
                              </>
                            )}
                          </div>
                          {r.notes && (
                            <p className="text-[10px] sm:text-[11px] text-slate-500 line-clamp-1 mt-0.5 italic">
                              "{r.notes}"
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="text-right flex-shrink-0 ml-2 sm:ml-3">
                        <p className="text-xs sm:text-sm font-bold text-slate-900 group-hover:text-emerald-600 transition">
                          {fmt(Number(r.total_amount))}
                        </p>
                        {r.tax_amount ? (
                          <p className="text-[9px] sm:text-[10px] text-slate-400">Tax: {fmt(Number(r.tax_amount))}</p>
                        ) : null}
                      </div>
                    </div>
                  ))}
                  {filteredReceipts.length > visibleCount && (
                    <button
                      type="button"
                      onClick={() => setVisibleCount((c) => c + 60)}
                      className="w-full py-2.5 text-xs font-bold text-emerald-700 bg-white border border-slate-200 rounded-xl hover:border-emerald-300"
                    >
                      Show more ({filteredReceipts.length - visibleCount} more)
                    </button>
                  )}
                </div>
              </div>

              {filteredReceipts.length > 0 && (
                <div className="mt-3 pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-500">
                  <span>
                    Showing {filteredReceipts.length} receipt{filteredReceipts.length !== 1 ? 's' : ''}
                  </span>
                  <button
                    onClick={handleExportCSV}
                    className="text-emerald-600 hover:text-emerald-700 font-semibold flex items-center gap-1 self-start sm:self-auto"
                  >
                    <Download className="w-3.5 h-3.5" /> Download these receipts (CSV)
                  </button>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Receipt Detail Modal */}
      {activeReceipt && (
        <ReceiptDetailModal
          receipt={activeReceipt}
          onClose={() => setActiveReceipt(null)}
          onDeleted={(deletedId) => {
            setReceipts((prev) => prev.filter((r) => r.id !== deletedId));
            setActiveReceipt(null);
          }}
          onUpdated={(updated) => {
            setReceipts((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
            setActiveReceipt(updated);
          }}
        />
      )}
    </div>
  );
}

