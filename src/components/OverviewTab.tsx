import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Eye,
  FileDown,
  Lock,
  Minus,
  Plus,
  Printer,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import type { AppLanguage, FinanceState, MonthlyFixedExpense } from '../types';
import { getTranslations } from '../utils/i18n';
import { firstDayOfMonthIso, formatShillings, todayIso } from '../utils/format';
import {
  computeExpenseBreakdown,
  generateCombinedPdfPack,
  generatePdfReport,
  REPORT_DEFINITIONS,
  type GeneratedPdfResult,
  type ReportKey,
} from '../utils/pdfReports';
import { KpiStrip } from './KpiStrip';

interface OverviewTabProps {
  state: FinanceState;
  language: AppLanguage;
  fromDate: string;
  toDate: string;
  onFromDateChange: (val: string) => void;
  onToDateChange: (val: string) => void;
  onSaveSettings: (patch: {
    language?: AppLanguage;
    target?: number;
    autoRefreshOnOpen?: boolean;
    onboardingCompleted?: boolean;
    khumsEnabled?: boolean;
    monthlyFixedExpenses?: MonthlyFixedExpense[];
  }) => Promise<void>;
  onNavigateTab: (tab: 'working-capital' | 'long-term' | 'investments') => void;
  onQuickAddTransaction: (direction: 'expense' | 'income') => void;
  onOpenStatementImport: () => void;
  onOpenSetup: () => void;
  onRequirePro: (feature: 'ai_import' | 'reports') => void;
  onAuthorizeReport: () => Promise<boolean>;
}

export function OverviewTab({
  state,
  language,
  fromDate,
  toDate,
  onFromDateChange,
  onToDateChange,
  onSaveSettings,
  onNavigateTab,
  onQuickAddTransaction,
  onOpenStatementImport,
  onOpenSetup,
  onRequirePro,
  onAuthorizeReport,
}: OverviewTabProps) {
  const { settings, snapshot, transactions } = state;
  const currency = 'TZS';
  const t = getTranslations(language);
  const isPro = settings.plan === 'pro';

  const [targetInput, setTargetInput] = useState(String(settings.target));
  const [showOptions, setShowOptions] = useState(false);
  const [reportNotice, setReportNotice] = useState<string>('');
  const [reportError, setReportError] = useState<string>('');
  const [lastDownload, setLastDownload] = useState<GeneratedPdfResult | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const prevUrlRef = useRef<string | null>(null);
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    setTargetInput(String(settings.target));
  }, [settings.target]);

  useEffect(() => {
    return () => {
      if (prevUrlRef.current) {
        URL.revokeObjectURL(prevUrlRef.current);
      }
    };
  }, []);

  const registerPdfResult = (res: GeneratedPdfResult) => {
    if (prevUrlRef.current && prevUrlRef.current !== res.blobUrl) {
      URL.revokeObjectURL(prevUrlRef.current);
    }
    prevUrlRef.current = res.blobUrl;
    setLastDownload(res);
    const detail = res.pageCount
      ? ` (${res.pageCount} ${res.pageCount === 1 ? 'page' : 'pages'})`
      : '';
    setReportNotice(`Prepared ${res.filename}${detail}`);
    setReportError('');
    setPreviewOpen(true);
  };

  const periodLabel = useMemo(
    () => (fromDate || toDate ? `${fromDate || 'Start'} to ${toDate || 'Today'}` : 'All Dates'),
    [fromDate, toDate]
  );

  const periodCashFlow = useMemo(
    () =>
      transactions
        .filter((tx) => (!fromDate || tx.date >= fromDate) && (!toDate || tx.date <= toDate))
        .reduce((acc, tx) => acc + tx.amount, 0),
    [transactions, fromDate, toDate]
  );

  const thisMonthStats = useMemo(() => {
    const startOfMonth = firstDayOfMonthIso();
    const today = todayIso();
    let spent = 0;
    let received = 0;
    for (const tx of transactions) {
      if (tx.date < startOfMonth || tx.date > today) continue;
      if (tx.amount < 0) spent += Math.abs(tx.amount);
      else if (tx.amount > 0) received += tx.amount;
    }
    const plannedBudget = (settings.monthlyFixedExpenses || []).reduce(
      (sum, item) => sum + (Number(item.amount) > 0 ? Number(item.amount) : 0),
      0
    );
    const remaining = plannedBudget > 0 ? plannedBudget - spent : 0;
    const pctUsed = plannedBudget > 0 ? Math.min(100, (spent / plannedBudget) * 100) : 0;
    const rawPct = plannedBudget > 0 ? (spent / plannedBudget) * 100 : 0;
    return { spent, received, plannedBudget, remaining, pctUsed, rawPct };
  }, [transactions, settings.monthlyFixedExpenses]);

  const applyDatePreset = (preset: 'this_month' | 'last_month' | 'last_90' | 'ytd' | 'all') => {
    const now = new Date();
    const fmt = (d: Date) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    if (preset === 'this_month') {
      onFromDateChange(firstDayOfMonthIso());
      onToDateChange(todayIso());
    } else if (preset === 'last_month') {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const end = new Date(now.getFullYear(), now.getMonth(), 0);
      onFromDateChange(fmt(start));
      onToDateChange(fmt(end));
    } else if (preset === 'last_90') {
      const start = new Date(now.getTime() - 89 * 86400000);
      onFromDateChange(fmt(start));
      onToDateChange(todayIso());
    } else if (preset === 'ytd') {
      onFromDateChange(`${now.getFullYear()}-01-01`);
      onToDateChange(todayIso());
    } else {
      onFromDateChange('');
      onToDateChange('');
    }
  };

  const expenseBreakdown = useMemo(
    () => computeExpenseBreakdown(transactions, fromDate, toDate, false),
    [transactions, fromDate, toDate]
  );

  const expensePieSegments = useMemo(() => {
    const { slices, totalExpenses } = expenseBreakdown;
    if (slices.length === 0 || totalExpenses <= 0) return [];
    const radius = 64;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;
    return slices.map((s) => {
      const length = (s.amount / totalExpenses) * circumference;
      const seg = {
        ...s,
        dashArray: `${length} ${circumference - length}`,
        dashOffset: -offset,
      };
      offset += length;
      return seg;
    });
  }, [expenseBreakdown]);

  const target = settings.target > 0 ? settings.target : 1;
  const targetProgressItems = useMemo(() => {
    const items = [
      { label: 'Net worth', value: snapshot.nw, accent: true },
      { label: 'Cash & wallets', value: snapshot.bank + snapshot.hand, accent: false },
      { label: 'Investments', value: snapshot.stocks + snapshot.bf, accent: false },
    ];
    return items.map((it) => ({
      ...it,
      pct: (it.value / target) * 100,
    }));
  }, [snapshot, target]);

  const maxTargetPct = useMemo(() => {
    const highest = Math.max(100, ...targetProgressItems.map((i) => i.pct));
    return Math.ceil(highest / 10) * 10;
  }, [targetProgressItems]);

  const monthlySeries = useMemo(() => {
    const buckets = new Map<string, { month: string; income: number; expenses: number }>();
    for (const tx of transactions) {
      if (tx.activity !== 'operating') continue;
      const month = tx.date.slice(0, 7);
      if (!month) continue;
      const cur = buckets.get(month) ?? { month, income: 0, expenses: 0 };
      if (tx.amount > 0) cur.income += tx.amount;
      else if (tx.amount < 0) cur.expenses += Math.abs(tx.amount);
      buckets.set(month, cur);
    }
    return [...buckets.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-6);
  }, [transactions]);

  const maxMonthlyVal = useMemo(
    () => Math.max(1, ...monthlySeries.flatMap((m) => [m.income, m.expenses])),
    [monthlySeries]
  );

  const handleGenerateSingle = async (key: ReportKey) => {
    if (!isPro) {
      onRequirePro('reports');
      return;
    }
    try {
      const ok = await onAuthorizeReport();
      if (!ok) {
        onRequirePro('reports');
        return;
      }
      registerPdfResult(generatePdfReport(key, state, fromDate, toDate));
    } catch (e) {
      setReportError(`Export failed: ${(e as Error).message}`);
    }
  };

  const handleGenerateAll = async () => {
    if (!isPro) {
      onRequirePro('reports');
      return;
    }
    try {
      const ok = await onAuthorizeReport();
      if (!ok) {
        onRequirePro('reports');
        return;
      }
      registerPdfResult(generateCombinedPdfPack(state, fromDate, toDate));
    } catch (e) {
      setReportError(`Export failed: ${(e as Error).message}`);
    }
  };

  const handlePrintPdf = () => {
    try {
      const frameWin = previewFrameRef.current?.contentWindow;
      if (frameWin) {
        frameWin.focus();
        frameWin.print();
        return;
      }
    } catch {
      // Fallback to browser window print if iframe print is restricted
    }
    window.print();
  };

  return (
    <div className="space-y-5 sm:space-y-6">
      <KpiStrip
        items={[
          {
            label: t.kpiWorkingCapital,
            value: formatShillings(snapshot.wc, currency),
            sublabel: t.currentMinusLiab,
          },
          {
            label: t.kpiPeriodCashFlow,
            value: formatShillings(periodCashFlow, currency),
            tone: periodCashFlow > 0 ? 'positive' : periodCashFlow < 0 ? 'negative' : 'default',
            sublabel: periodLabel,
          },
          {
            label: t.kpiPortfolioValue,
            value: formatShillings(snapshot.port, currency),
            sublabel: t.portfolioSub,
          },
          {
            label: t.kpiNetWorth,
            value: formatShillings(snapshot.nw, currency),
            sublabel: `${((snapshot.nw / target) * 100).toFixed(1)}% ${t.ofTarget}`,
          },
        ]}
      />

      {/* Clean Action & Period Bar */}
      <section className="rounded-lg border border-[#242424] bg-[#121212] px-4 py-3.5 sm:px-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          {/* Left: Quick Date Presets */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:gap-2 sm:overflow-visible sm:pb-0">
            {(
              [
                { key: 'this_month', label: t.thisMonth },
                { key: 'last_month', label: t.lastMonth },
                { key: 'last_90', label: t.last90Days },
                { key: 'ytd', label: t.yearToDate },
                { key: 'all', label: t.allDates },
              ] as const
            ).map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => applyDatePreset(p.key)}
                className="min-h-[36px] shrink-0 whitespace-nowrap rounded border border-[#282828] bg-[#0B0B0B] px-2.5 py-1 text-xs text-[#CCCCCC] transition-colors hover:border-[#C1121F] hover:text-white sm:min-h-[34px]"
              >
                {p.label}
              </button>
            ))}

            <button
              type="button"
              onClick={() => setShowOptions((prev) => !prev)}
              aria-expanded={showOptions}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded border border-[#282828] bg-[#0B0B0B] px-2.5 py-1 text-xs font-medium text-[#BDBDBD] transition-colors hover:border-[#C1121F] hover:text-white sm:min-h-[34px]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>{language === 'sw' ? 'Mipangilio' : 'More'}</span>
              {showOptions ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {/* Right: 1-Tap Logging Shortcuts */}
          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
            <button
              type="button"
              onClick={() => onQuickAddTransaction('income')}
              className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-emerald-800/70 bg-emerald-950/30 px-3.5 py-1.5 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-900/50 sm:min-h-0 sm:py-2"
            >
              <Plus className="h-3.5 w-3.5" />
              {language === 'sw' ? 'Mapato' : 'Add Income'}
            </button>
            <button
              type="button"
              onClick={() => onQuickAddTransaction('expense')}
              className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-[#C1121F] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#D91A28] sm:min-h-0 sm:py-2"
            >
              <Minus className="h-3.5 w-3.5" />
              {language === 'sw' ? 'Matumizi' : 'Add Expense'}
            </button>
          </div>
        </div>

        {/* Collapsible Secondary Settings & Tools */}
        {showOptions && (
          <div className="mt-3.5 flex flex-col gap-3 border-t border-[#202020] pt-3.5 lg:flex-row lg:flex-wrap lg:items-end lg:justify-between">
            <div className="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2 sm:flex sm:flex-wrap sm:items-end">
              <label className="flex flex-col gap-1 text-xs text-[#9A9A9A]">
                <span>{t.periodFrom}</span>
                <input
                  type="date"
                  value={fromDate}
                  onChange={(e) => onFromDateChange(e.target.value)}
                  className="font-mono-nums h-10 w-full rounded-md border border-[#2A2A2A] bg-[#0B0B0B] px-2.5 text-base text-white focus:border-[#C1121F] focus:outline-none sm:h-9 sm:w-auto sm:text-xs"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[#9A9A9A]">
                <span>{t.periodTo}</span>
                <input
                  type="date"
                  value={toDate}
                  onChange={(e) => onToDateChange(e.target.value)}
                  className="font-mono-nums h-10 w-full rounded-md border border-[#2A2A2A] bg-[#0B0B0B] px-2.5 text-base text-white focus:border-[#C1121F] focus:outline-none sm:h-9 sm:w-auto sm:text-xs"
                />
              </label>
              <label className="min-[400px]:col-span-2 flex flex-col gap-1 text-xs text-[#9A9A9A] sm:col-span-1">
                <span>{t.targetNetWorth}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={targetInput}
                  onChange={(e) => setTargetInput(e.target.value)}
                  onBlur={() => {
                    const parsed = Number(targetInput.replace(/,/g, '').trim());
                    if (Number.isFinite(parsed) && parsed > 0 && parsed !== settings.target) {
                      void onSaveSettings({ target: parsed });
                    } else {
                      setTargetInput(String(settings.target));
                    }
                  }}
                  className="font-mono-nums h-10 w-full rounded-md border border-[#2A2A2A] bg-[#0B0B0B] px-2.5 text-base text-white focus:border-[#C1121F] focus:outline-none sm:h-9 sm:w-40 sm:text-xs"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={onOpenSetup}
                className="inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md border border-[#2C2C2C] bg-[#0B0B0B] px-3 text-xs font-medium text-[#E0E0E0] transition-colors hover:border-[#C1121F] hover:text-white"
              >
                {t.setupAndFixed}
              </button>

              <button
                type="button"
                onClick={() => {
                  if (!isPro) {
                    onRequirePro('ai_import');
                    return;
                  }
                  onOpenStatementImport();
                }}
                className="inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#2C2C2C] bg-[#0B0B0B] px-3 text-xs font-medium text-[#E0E0E0] transition-colors hover:border-[#C1121F] hover:text-white"
              >
                {isPro ? (
                  <Sparkles className="h-3.5 w-3.5 text-[#C1121F]" />
                ) : (
                  <Lock className="h-3.5 w-3.5 text-[#C1121F]" />
                )}
                <span>{t.importStatementAi}</span>
              </button>

              <div
                role="group"
                aria-label="Language"
                className="inline-flex h-9 items-center rounded-md border border-[#2C2C2C] bg-[#0B0B0B] p-0.5"
              >
                {(['en', 'sw'] as const).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => void onSaveSettings({ language: lang })}
                    className={`rounded px-2.5 py-1 text-xs font-semibold uppercase transition-colors ${
                      language === lang
                        ? 'bg-[#C1121F] text-white'
                        : 'text-[#9A9A9A] hover:text-white'
                    }`}
                  >
                    {lang}
                  </button>
                ))}
              </div>

              <label className="flex h-9 cursor-pointer items-center gap-2 text-xs text-[#CCCCCC]">
                <input
                  type="checkbox"
                  checked={settings.autoRefreshOnOpen}
                  onChange={(e) => void onSaveSettings({ autoRefreshOnOpen: e.target.checked })}
                  className="h-3.5 w-3.5 accent-[#C1121F]"
                />
                <span className="whitespace-nowrap">{t.autoUpdatePrices}</span>
              </label>
            </div>
          </div>
        )}
      </section>

      {/* Primary Visuals: Student Monthly Budget + Spending Breakdown + Goal Progress */}
      <section className="grid grid-cols-1 gap-4 sm:gap-5 md:grid-cols-2 xl:grid-cols-3">
        {/* Card 1: Monthly Budget Check */}
        <div className="flex flex-col justify-between rounded-lg border border-[#242424] bg-[#121212] p-4 sm:p-5">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-white">
                {language === 'sw' ? 'Bajeti ya mwezi huu' : 'This month budget'}
              </h2>
              {thisMonthStats.plannedBudget > 0 && (
                <span
                  className={`font-mono-nums text-xs font-medium ${
                    thisMonthStats.remaining >= 0 ? 'text-emerald-400' : 'text-red-400'
                  }`}
                >
                  {thisMonthStats.remaining >= 0
                    ? `${formatShillings(thisMonthStats.remaining, currency, 0)} left`
                    : `${formatShillings(Math.abs(thisMonthStats.remaining), currency, 0)} over`}
                </span>
              )}
            </div>

            {thisMonthStats.plannedBudget > 0 ? (
              <div className="mt-4 space-y-3">
                <div>
                  <div className="mb-1.5 flex items-baseline justify-between text-xs">
                    <span className="text-[#9A9A9A]">
                      {language === 'sw' ? 'Imetumika' : 'Spent'}
                    </span>
                    <span className="font-mono-nums text-white">
                      {formatShillings(thisMonthStats.spent, currency, 0)} /{' '}
                      {formatShillings(thisMonthStats.plannedBudget, currency, 0)}
                    </span>
                  </div>
                  <div className="h-3 w-full overflow-hidden rounded bg-[#1A1A1A]">
                    <div
                      className={`h-full transition-all duration-300 ${
                        thisMonthStats.rawPct > 100
                          ? 'bg-red-500'
                          : thisMonthStats.rawPct > 80
                            ? 'bg-amber-500'
                            : 'bg-[#C1121F]'
                      }`}
                      style={{ width: `${thisMonthStats.pctUsed}%` }}
                    />
                  </div>
                  <p className="font-mono-nums mt-1.5 text-[11px] text-[#8A8A8A]">
                    {thisMonthStats.rawPct.toFixed(0)}% of planned monthly budget
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3 border-t border-[#202020] pt-3">
                  <div>
                    <p className="text-[11px] text-[#8A8A8A]">
                      {language === 'sw' ? 'Imepokelewa' : 'Received'}
                    </p>
                    <p className="font-mono-nums mt-0.5 text-sm font-semibold text-emerald-400">
                      {formatShillings(thisMonthStats.received, currency, 0)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-[#8A8A8A]">
                      {language === 'sw' ? 'Matumizi' : 'Spent'}
                    </p>
                    <p className="font-mono-nums mt-0.5 text-sm font-semibold text-white">
                      {formatShillings(thisMonthStats.spent, currency, 0)}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-4 rounded border border-dashed border-[#2A2A2A] px-4 py-6 text-center">
                <p className="text-xs text-[#9A9A9A]">
                  {language === 'sw'
                    ? 'Weka gharama zako za kila mwezi (hosteli, chakula, data, nauli) kufuatilia bajeti.'
                    : 'Set your monthly student costs (hostel, meals, transport, data) to track your budget.'}
                </p>
                <button
                  type="button"
                  onClick={onOpenSetup}
                  className="mt-3 rounded-md border border-[#303030] px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:border-[#C1121F]"
                >
                  {language === 'sw' ? 'Weka Bajeti' : 'Set Monthly Budget'}
                </button>
              </div>
            )}
          </div>

          <div className="mt-4 border-t border-[#202020] pt-3.5">
            <div className="mb-2 flex items-center justify-between text-[11px] text-[#8A8A8A]">
              <span>{language === 'sw' ? 'Lengo la akiba' : 'Savings goal'}</span>
              <span className="font-mono-nums">{formatShillings(target, currency, 0)}</span>
            </div>
            <div className="space-y-2.5">
              {targetProgressItems.map((row) => {
                const barWidth = Math.max(0, Math.min(100, (row.pct / maxTargetPct) * 100));
                return (
                  <div key={row.label} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className={row.accent ? 'font-medium text-white' : 'text-[#A8A8A8]'}>
                        {row.label}
                      </span>
                      <span className="font-mono-nums text-[#D4D4D4]">
                        {row.pct.toFixed(0)}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded bg-[#1A1A1A]">
                      <div
                        className={`h-full transition-all duration-300 ${
                          row.accent ? 'bg-[#C1121F]' : 'bg-[#6F6F6F]'
                        }`}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Card 2: Income vs Spending (Last 6 Months) */}
        <div className="flex flex-col rounded-lg border border-[#242424] bg-[#121212] p-4 sm:p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">
              {language === 'sw' ? 'Mapato vs matumizi (miezi 6)' : 'Income vs spending (6m)'}
            </h2>
            <div className="flex items-center gap-3 text-xs text-[#9A9A9A]">
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 bg-[#C1121F]" />
                {language === 'sw' ? 'Mapato' : 'In'}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 bg-[#707070]" />
                {language === 'sw' ? 'Matumizi' : 'Out'}
              </span>
            </div>
          </div>

          {monthlySeries.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded border border-dashed border-[#2A2A2A] px-6 py-10 text-center">
              <p className="text-xs text-[#9A9A9A]">
                {language === 'sw'
                  ? 'Hakuna miamala bado. Ongeza ya kwanza!'
                  : 'No income or expenses logged yet.'}
              </p>
              <button
                type="button"
                onClick={() => onQuickAddTransaction('expense')}
                className="mt-3 rounded-md border border-[#303030] px-4 py-1.5 text-xs font-medium text-white transition-colors hover:border-[#C1121F]"
              >
                {language === 'sw' ? 'Ongeza Matumizi' : 'Log First Expense'}
              </button>
            </div>
          ) : (
            <div className="flex-1 overflow-x-auto pb-1">
              <div className="flex min-w-[260px] items-end gap-3 pt-4">
                {monthlySeries.map((m) => {
                  const incH = Math.max(3, (m.income / maxMonthlyVal) * 160);
                  const expH = Math.max(3, (m.expenses / maxMonthlyVal) * 160);
                  return (
                    <div key={m.month} className="flex flex-1 flex-col items-center gap-2">
                      <div className="flex h-[168px] items-end gap-1.5">
                        <div
                          title={`${m.month} Income: ${formatShillings(m.income, currency)}`}
                          className="w-3 rounded-t-xs bg-[#C1121F] sm:w-4"
                          style={{ height: `${m.income > 0 ? incH : 0}px` }}
                        />
                        <div
                          title={`${m.month} Expenses: ${formatShillings(m.expenses, currency)}`}
                          className="w-3 rounded-t-xs bg-[#707070] sm:w-4"
                          style={{ height: `${m.expenses > 0 ? expH : 0}px` }}
                        />
                      </div>
                      <span className="font-mono-nums whitespace-nowrap text-[11px] text-[#8A8A8A]">
                        {m.month.slice(5)}/{m.month.slice(2, 4)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Card 3: Spending Pie Breakdown */}
        <div className="flex flex-col rounded-lg border border-[#242424] bg-[#121212] p-4 sm:p-5 md:col-span-2 xl:col-span-1">
          <div className="mb-4 flex items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">
              {language === 'sw' ? 'Mgawanyo wa matumizi' : 'Where money went'}
            </h2>
            <span className="font-mono-nums text-xs text-[#8A8A8A]">
              {formatShillings(expenseBreakdown.totalExpenses, currency, 0)}
            </span>
          </div>

          {expensePieSegments.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded border border-dashed border-[#2A2A2A] px-6 py-10 text-center">
              <p className="text-xs text-[#9A9A9A]">
                {language === 'sw'
                  ? `Hakuna matumizi kwa kipindi cha ${periodLabel}.`
                  : `No expenses logged for ${periodLabel}.`}
              </p>
              <button
                type="button"
                onClick={() => onNavigateTab('working-capital')}
                className="mt-3 rounded-md border border-[#303030] px-4 py-1.5 text-xs font-medium text-white transition-colors hover:border-[#C1121F]"
              >
                {language === 'sw' ? 'Fungua Matumizi' : 'Open Spending Log'}
              </button>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center gap-4 sm:flex-row lg:flex-col xl:flex-row">
              <div className="relative flex shrink-0 items-center justify-center">
                <svg
                  width="156"
                  height="156"
                  viewBox="0 0 160 160"
                  role="img"
                  aria-label="Period expenses breakdown pie chart"
                >
                  <circle cx="80" cy="80" r="64" fill="none" stroke="#1E1E1E" strokeWidth="26" />
                  {expensePieSegments.map((seg) => (
                    <circle
                      key={seg.category}
                      cx="80"
                      cy="80"
                      r="64"
                      fill="none"
                      stroke={seg.color}
                      strokeWidth="26"
                      strokeDasharray={seg.dashArray}
                      strokeDashoffset={seg.dashOffset}
                      transform="rotate(-90 80 80)"
                    >
                      <title>
                        {seg.category}: {formatShillings(seg.amount, currency, 0)} (
                        {seg.pct.toFixed(1)}%)
                      </title>
                    </circle>
                  ))}
                </svg>
                <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="text-[10px] text-[#8A8A8A]">Categories</span>
                  <span className="font-mono-nums text-sm font-semibold text-white">
                    {expensePieSegments.length}
                  </span>
                </div>
              </div>

              <div className="w-full min-w-0 flex-1 space-y-2">
                {expensePieSegments.map((seg) => (
                  <div
                    key={seg.category}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-2 text-[#D4D4D4]">
                      <span
                        className="inline-block h-2.5 w-2.5 shrink-0 rounded-xs"
                        style={{ backgroundColor: seg.color }}
                      />
                      <span className="truncate">{seg.category}</span>
                    </span>
                    <span className="font-mono-nums shrink-0 text-[#B0B0B0]">
                      {seg.pct.toFixed(0)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* PDF Reports (CSV export buttons removed) */}
      <section className="rounded-lg border border-[#242424] bg-[#121212] p-4 sm:p-5">
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
              <span>{t.reportsTitle}</span>
              {!isPro && <Lock className="h-3.5 w-3.5 text-[#C1121F]" />}
            </h2>
            <p className="mt-0.5 text-xs text-[#888888]">
              <span className="font-mono-nums text-[#D4D4D4]">{periodLabel}</span> ·{' '}
              {t.reportsSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleGenerateAll()}
            className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-[#C1121F] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#D91A28] sm:min-h-0"
          >
            {isPro ? <FileDown className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
            {t.generateAllPdf}
          </button>
        </div>

        {!isPro && (
          <div className="mb-4 flex flex-col gap-3 rounded-md border border-[#7F1D1D]/70 bg-[#1B0A0C] px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between">
            <span className="text-[#F0D4D6]">{t.proLockedNotice}</span>
            <button
              type="button"
              onClick={() => onRequirePro('reports')}
              className="inline-flex min-h-[36px] shrink-0 items-center justify-center rounded-md bg-[#C1121F] px-4 py-1.5 font-semibold text-white transition-colors hover:bg-[#D91A28] sm:min-h-0"
            >
              {t.unlockProButton}
            </button>
          </div>
        )}

        {reportError && (
          <p
            className="mb-3 rounded-md border border-[#7F1D1D] bg-[#200A0C] px-4 py-2.5 text-xs text-red-400"
            role="alert"
          >
            {reportError}
          </p>
        )}

        {lastDownload && (
          <div
            role="status"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#2A2A2A] bg-[#0B0B0B] px-4 py-2.5 text-xs"
          >
            <span className="text-emerald-400">{reportNotice}</span>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => setPreviewOpen(true)}
                className="inline-flex items-center gap-1.5 font-medium text-[#E0E0E0] hover:text-white"
              >
                <Eye className="h-3.5 w-3.5" />
                Preview / Print PDF
              </button>
              <a
                href={lastDownload.blobUrl}
                download={lastDownload.filename}
                className="inline-flex items-center gap-1.5 font-semibold text-[#C1121F] hover:underline"
              >
                <FileDown className="h-3.5 w-3.5" />
                Download {lastDownload.filename}
              </a>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {REPORT_DEFINITIONS.map((rep) => (
            <button
              key={rep.key}
              type="button"
              onClick={() => void handleGenerateSingle(rep.key)}
              className="flex items-center justify-between rounded-md border border-[#2A2A2A] bg-[#0B0B0B] px-4 py-3 text-left transition-colors hover:border-[#C1121F]"
            >
              <div>
                <p className="text-sm font-medium text-white">{rep.title}</p>
                <p className="mt-0.5 text-xs text-[#7E7E7E]">{rep.description}</p>
              </div>
              {isPro ? (
                <FileDown className="h-4 w-4 shrink-0 text-[#8A8A8A]" />
              ) : (
                <Lock className="h-4 w-4 shrink-0 text-[#C1121F]" />
              )}
            </button>
          ))}
        </div>
      </section>

      {/* In-app PDF Preview Modal */}
      {previewOpen && lastDownload && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={lastDownload.title}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 p-0 sm:items-center sm:p-4"
        >
          <div className="flex h-[92dvh] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl border border-[#2C2C2C] bg-[#121212] sm:h-[88vh] sm:rounded-lg">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#242424] px-4 py-3 sm:gap-3 sm:px-5">
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-sm font-semibold text-white">{lastDownload.title}</h3>
                <p className="font-mono-nums truncate text-xs text-[#8A8A8A]">
                  {lastDownload.filename}
                  {lastDownload.pageCount
                    ? ` · ${lastDownload.pageCount} ${lastDownload.pageCount === 1 ? 'page' : 'pages'}`
                    : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handlePrintPdf}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#323232] bg-[#1A1A1A] px-3 py-1.5 text-xs font-medium text-white hover:border-[#C1121F]"
                >
                  <Printer className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Print / Save PDF</span>
                  <span className="sm:hidden">Print</span>
                </button>
                <a
                  href={lastDownload.blobUrl}
                  download={lastDownload.filename}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#C1121F] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#D91A28]"
                >
                  <FileDown className="h-3.5 w-3.5" />
                  Save PDF
                </a>
                <button
                  type="button"
                  onClick={() => setPreviewOpen(false)}
                  aria-label="Close preview"
                  className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded text-[#9A9A9A] hover:bg-[#222222] hover:text-white sm:min-h-0 sm:min-w-0 sm:p-1.5"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <iframe
              ref={previewFrameRef}
              src={lastDownload.blobUrl}
              title={lastDownload.title}
              className="h-full w-full flex-1 bg-white"
            />
            <div className="pb-safe border-t border-[#242424] bg-[#0B0B0B] px-4 py-2 text-[11px] text-[#8A8A8A] sm:px-5">
              If your browser preview blocks direct file downloads, click Print / Save PDF or open the app in a standalone tab.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
