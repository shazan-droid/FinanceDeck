import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  DEFAULT_FIXED_EXPENSE_TEMPLATE,
  type AdminUserRecord,
  type AppLanguage,
  type AppSettings,
  type BalanceEntry,
  type BalanceSection,
  type BalanceType,
  type BillingConfigResponse,
  type FinanceState,
  type HoldingEntry,
  type HoldingKind,
  type IndicatorEntry,
  type KhumsTaxConfig,
  type MonthlyFixedExpense,
  type ParsedStatementItem,
  type PaymentClaimStatus,
  type PaymentProvider,
  type PlanTier,
  type PriceSource,
  type RunwayMetrics,
  type SnapshotMetrics,
  type SubscriptionInfo,
  type TransactionActivity,
  type TransactionEntry,
} from '../types';

export const ADMIN_EMAIL = 'syedshazanrizvi@gmail.com';
export const DEFAULT_WHATSAPP_NUMBER = '255676252116';
export const PRO_PRICE_USD = 5;
export const PRO_PRICE_TZS_APPROX = 13250;
export const PRO_DURATION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FIRESTORE_BASE64_CHARS = 780_000;
const MAX_BINARY_BYTES = 560_000;

const VALID_SOURCES = new Set<string>([
  'DSE',
  'UTT AMIS',
  'Fixed',
  'Yahoo',
  'StockAnalysis',
  'Investing.com',
  'Web',
  'Manual',
]);
const VALID_ACTIVITIES = new Set<string>(['operating', 'investing', 'financing']);
const VALID_BALANCE_TYPES = new Set<string>([
  'Cash in bank',
  'Cash in hand',
  'Receivable',
  'Payable',
  'Property',
  'Loan',
  'Other',
]);
const VALID_HOLDING_KINDS = new Set<string>([
  'DSE Stock',
  'ETF',
  'Bond',
  'Fund',
  'Stock',
  'Other',
]);
const VALID_SECTIONS = new Set<string>([
  'current_asset',
  'current_liability',
  'longterm_asset',
  'longterm_liability',
]);

function clip(val: unknown, max: number): string {
  return String(val ?? '').slice(0, max);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function nowStamp(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function normalizeEmail(email: string | null | undefined): string {
  return String(email ?? '').trim().toLowerCase();
}

export function isAdminEmail(email: string | null | undefined): boolean {
  return normalizeEmail(email) === ADMIN_EMAIL;
}

function normalizeIsoDate(raw: unknown): string {
  if (typeof raw !== 'string') return todayIso();
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return todayIso();
}

function nextLocalId(items: Array<{ id: number }>): number {
  let max = 0;
  for (const item of items) {
    if (Number.isFinite(item.id) && item.id > max) max = item.id;
  }
  return max + 1;
}

function computeDaysRemaining(expiresAt: string): number | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  const diff = ms - Date.now();
  if (diff <= 0) return 0;
  return Math.ceil(diff / DAY_MS);
}

function isIsoExpired(expiresAt: string): boolean {
  if (!expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) && ms <= Date.now();
}

function sanitizeProvider(raw: unknown): PaymentProvider {
  const s = String(raw ?? 'none');
  if (
    s === 'mobile_money' ||
    s === 'card_preview' ||
    s === 'qr_whatsapp' ||
    s === 'admin_manual'
  ) {
    return s;
  }
  return 'none';
}

function sanitizeMonthlyFixedExpenses(raw: unknown): MonthlyFixedExpense[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_FIXED_EXPENSE_TEMPLATE.map((x) => ({ ...x }));
  }
  const cleaned: MonthlyFixedExpense[] = raw
    .slice(0, 25)
    .map((item, idx) => {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const description = clip(obj.description, 120).trim();
      const category = clip(obj.category || 'Other', 80).trim() || 'Other';
      const amt = Number(obj.amount);
      return {
        id: clip(obj.id || `exp-${idx + 1}`, 64).trim() || `exp-${idx + 1}`,
        category,
        description,
        amount: Number.isFinite(amt) && amt >= 0 ? amt : 0,
      };
    })
    .filter((item) => item.description.length > 0);
  return cleaned.length > 0 ? cleaned : DEFAULT_FIXED_EXPENSE_TEMPLATE.map((x) => ({ ...x }));
}

export function computeSnapshot(balance: BalanceEntry[], holdings: HoldingEntry[]): SnapshotMetrics {
  let ca = 0;
  let cl = 0;
  let la = 0;
  let ll = 0;
  let bank = 0;
  let hand = 0;

  for (const r of balance) {
    const val = Number(r.amount || 0);
    if (r.section === 'current_asset') ca += val;
    else if (r.section === 'current_liability') cl += val;
    else if (r.section === 'longterm_asset') la += val;
    else if (r.section === 'longterm_liability') ll += val;

    if (r.type === 'Cash in bank') bank += val;
    else if (r.type === 'Cash in hand') hand += val;
  }

  let port = 0;
  let stocks = 0;
  let bf = 0;

  for (const h of holdings) {
    if (h.units <= 0) continue;
    const px = h.price > 0 ? h.price : h.cost;
    const val = h.units * px;
    port += val;
    if (h.kind === 'DSE Stock' || h.kind === 'Stock' || h.kind === 'ETF') {
      stocks += val;
    } else if (h.kind === 'Bond' || h.kind === 'Fund') {
      bf += val;
    }
  }

  la += port;
  return {
    ca,
    cl,
    la,
    ll,
    port,
    wc: ca - cl,
    nw: ca + la - cl - ll,
    bank,
    hand,
    stocks,
    bf,
  };
}

export function computeRunway(balance: BalanceEntry[], transactions: TransactionEntry[]): RunwayMetrics {
  let cash = 0;
  for (const b of balance) {
    if (b.section === 'current_asset' && (b.type === 'Cash in bank' || b.type === 'Cash in hand')) {
      cash += Number(b.amount || 0);
    }
  }

  const since = new Date();
  since.setDate(since.getDate() - 90);
  const sinceIso = since.toISOString().slice(0, 10);

  let totalOut = 0;
  for (const t of transactions) {
    if (t.amount < 0 && t.activity === 'operating' && t.date >= sinceIso) {
      totalOut += Math.abs(Number(t.amount || 0));
    }
  }

  const burn = totalOut / 3;
  return {
    burn,
    months: burn > 0 ? cash / burn : null,
  };
}

function sortBalance(items: BalanceEntry[]): BalanceEntry[] {
  return [...items].sort((a, b) => {
    if (a.section !== b.section) return a.section.localeCompare(b.section);
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    return b.id - a.id;
  });
}

function sortTransactions(items: TransactionEntry[]): TransactionEntry[] {
  return [...items].sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return b.id - a.id;
  });
}

function sortHoldings(items: HoldingEntry[]): HoldingEntry[] {
  return [...items].sort((a, b) => {
    const cmp = a.symbol.localeCompare(b.symbol);
    return cmp !== 0 ? cmp : a.id - b.id;
  });
}

function sortIndicators(items: IndicatorEntry[]): IndicatorEntry[] {
  return [...items].sort((a, b) => {
    const cmp = a.name.localeCompare(b.name);
    return cmp !== 0 ? cmp : a.id - b.id;
  });
}

function rebuildState(base: {
  settings: AppSettings;
  balance: BalanceEntry[];
  transactions: TransactionEntry[];
  holdings: HoldingEntry[];
  indicators: IndicatorEntry[];
  khumsTaxConfig?: Partial<KhumsTaxConfig>;
}): FinanceState {
  const balance = sortBalance(base.balance);
  const transactions = sortTransactions(base.transactions);
  const holdings = sortHoldings(base.holdings);
  const indicators = sortIndicators(base.indicators);
  return {
    settings: base.settings,
    balance,
    transactions,
    holdings,
    indicators,
    snapshot: computeSnapshot(balance, holdings),
    runway: computeRunway(balance, transactions),
    khumsTaxConfig: base.khumsTaxConfig,
  };
}

async function sha256Hex(input: string): Promise<string> {
  const buf = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function dataUrlToBlob(dataUrlOrBase64: string, mimeType: string): Blob {
  const clean = dataUrlOrBase64.replace(/^data:[^;]+;base64,/, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

async function compressFileForFirestore(
  file: File,
  allowedMimes: string[],
  label: string
): Promise<{ mimeType: string; dataBase64: string }> {
  if (!allowedMimes.includes(file.type)) {
    throw new Error(`Unsupported ${label} file format.`);
  }

  if (file.type === 'application/pdf') {
    if (file.size > MAX_BINARY_BYTES) {
      throw new Error(
        `PDF ${label} must be 550 KB or smaller for cloud storage. Try compressing the PDF or uploading a photo instead.`
      );
    }
    const dataUrl = await readFileAsDataUrl(file);
    const base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
    if (base64.length > MAX_FIRESTORE_BASE64_CHARS) {
      throw new Error(`PDF ${label} exceeds the cloud storage size limit.`);
    }
    return { mimeType: 'application/pdf', dataBase64: base64 };
  }

  // If image is already compact, upload directly
  if (file.size <= MAX_BINARY_BYTES) {
    const dataUrl = await readFileAsDataUrl(file);
    const base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
    if (base64.length <= MAX_FIRESTORE_BASE64_CHARS) {
      return { mimeType: file.type, dataBase64: base64 };
    }
  }

  // Resize/compress image in browser canvas so QR codes & receipts always fit cleanly in Firestore
  const dataUrl = await readFileAsDataUrl(file);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`Could not decode ${label} image.`));
    el.src = dataUrl;
  });

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Browser canvas unavailable for image compression.');

  let maxDim = 1280;
  let quality = 0.82;
  let outMime = file.type === 'image/png' ? 'image/webp' : file.type;
  if (outMime !== 'image/webp' && outMime !== 'image/jpeg') outMime = 'image/jpeg';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (outMime === 'image/jpeg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const compressed = canvas.toDataURL(outMime, quality);
    const base64 = compressed.replace(/^data:[^;]+;base64,/, '');
    if (base64.length <= MAX_FIRESTORE_BASE64_CHARS) {
      return { mimeType: outMime, dataBase64: base64 };
    }
    maxDim = Math.round(maxDim * 0.78);
    quality = Math.max(0.45, quality - 0.12);
  }

  throw new Error(`${label} image is still too large after compression. Please pick a smaller image.`);
}

const STARTER_WATCHLIST: Array<{
  symbol: string;
  kind: HoldingKind;
  source: PriceSource;
  url: string;
}> = [
  { symbol: 'PAL', kind: 'DSE Stock', source: 'DSE', url: '' },
  { symbol: 'DCB', kind: 'DSE Stock', source: 'DSE', url: '' },
  { symbol: 'AFRIPRISE', kind: 'DSE Stock', source: 'DSE', url: '' },
  { symbol: 'VODA', kind: 'DSE Stock', source: 'DSE', url: '' },
  {
    symbol: 'UTT AMIS Liquid Fund',
    kind: 'Fund',
    source: 'UTT AMIS',
    url: 'https://uttamis.co.tz/uttamis2023/uttz/public/index.php',
  },
];

const STARTER_INDICATORS: Array<{
  name: string;
  url: string;
  regex: string;
}> = [
  {
    name: 'UTT AMIS Liquid Fund (NAV)',
    url: 'https://uttamis.co.tz/uttamis2023/uttz/public/index.php',
    regex: 'UTT_LIQUID',
  },
  {
    name: 'UTT AMIS Umoja Fund (NAV)',
    url: 'https://uttamis.co.tz/uttamis2023/uttz/public/index.php',
    regex: 'UTT_UMOJA',
  },
  {
    name: 'UTT AMIS Bond Fund (NAV)',
    url: 'https://uttamis.co.tz/uttamis2023/uttz/public/index.php',
    regex: 'UTT_BOND',
  },
  {
    name: 'DSE — CRDB Bank',
    url: 'https://dse.co.tz/en/all-equities',
    regex: 'DSE_CRDB',
  },
];

function buildSubscriptionFromMember(
  m: Record<string, unknown>,
  fallbackEmail: string
): { plan: PlanTier; subscription: SubscriptionInfo } {
  const rawPlan = m.plan === 'pro' ? 'pro' : 'free';
  const expiresAt = String(m.expiresAt || '');
  const expired = rawPlan === 'pro' && isIsoExpired(expiresAt);
  const plan: PlanTier = rawPlan === 'pro' && !expired ? 'pro' : 'free';
  const rawStatus = String(m.paymentStatus || 'none');
  const claimStatus: PaymentClaimStatus =
    plan === 'pro'
      ? 'paid'
      : expired || rawStatus === 'expired'
        ? 'expired'
        : rawStatus === 'pending_verification'
          ? 'pending_verification'
          : 'none';

  const subscription: SubscriptionInfo =
    plan === 'pro'
      ? {
          plan: 'pro',
          paidAmountUsd: Number(m.paidAmountUsd || PRO_PRICE_USD),
          paymentProvider:
            sanitizeProvider(m.paymentProvider) === 'none'
              ? 'admin_manual'
              : sanitizeProvider(m.paymentProvider),
          paymentRef: String(m.paymentRef || 'ADM-PRO'),
          payerHint: String(m.payerHint || m.claimUsername || fallbackEmail),
          paidAt: String(m.paidAt || ''),
          expiresAt,
          daysRemaining: computeDaysRemaining(expiresAt),
          claimStatus: 'paid',
          claimUsername: String(m.claimUsername || ''),
          claimNote: String(m.claimNote || ''),
          claimedAt: String(m.claimedAt || ''),
        }
      : {
          plan: 'free',
          paidAmountUsd: 0,
          paymentProvider: 'none',
          paymentRef: '',
          payerHint: '',
          paidAt: claimStatus === 'expired' ? String(m.paidAt || '') : '',
          expiresAt: claimStatus === 'expired' ? expiresAt : '',
          daysRemaining: claimStatus === 'expired' ? 0 : null,
          claimStatus,
          claimUsername: String(m.claimUsername || ''),
          claimNote: String(m.claimNote || ''),
          claimedAt: String(m.claimedAt || ''),
        };

  return { plan, subscription };
}

export async function ensureMemberRecord(
  user: User
): Promise<{ plan: PlanTier; subscription: SubscriptionInfo }> {
  const email = normalizeEmail(user.email);
  const fallbackName = (email.split('@')[0] || 'Member').slice(0, 120);
  const displayName = clip(user.displayName || fallbackName, 120);
  const memberRef = doc(db, 'members', user.uid);
  const nowIso = new Date().toISOString();

  try {
    const snap = await getDoc(memberRef);
    if (snap.exists()) {
      const data = snap.data() as Record<string, unknown>;
      const prevSeenMs = Date.parse(String(data.lastSeenAt || ''));
      if (!Number.isFinite(prevSeenMs) || Date.now() - prevSeenMs > 10 * 60 * 1000) {
        await updateDoc(memberRef, {
          displayName,
          lastSeenAt: nowIso,
          updatedAt: serverTimestamp(),
        }).catch(() => {
          // Non-fatal metadata update
        });
      }
      return buildSubscriptionFromMember(data, email);
    }

    // Check if admin pre-approved this email before first login
    let preapprovalData: Record<string, unknown> | null = null;
    let preId = '';
    if (email) {
      try {
        preId = await sha256Hex(email);
        const preSnap = await getDoc(doc(db, 'memberPreapprovals', preId));
        if (preSnap.exists()) {
          const pd = preSnap.data() as Record<string, unknown>;
          if (pd.plan === 'pro' && !isIsoExpired(String(pd.expiresAt || ''))) {
            preapprovalData = pd;
          }
        }
      } catch {
        preapprovalData = null;
      }
    }

    const memberPayload = preapprovalData
      ? {
          uid: user.uid,
          email,
          displayName,
          plan: 'pro' as const,
          paymentStatus: 'paid' as const,
          paymentProvider: sanitizeProvider(preapprovalData.paymentProvider || 'admin_manual'),
          paymentRef: clip(preapprovalData.paymentRef || 'ADM-PRO', 120),
          payerHint: clip(email, 80),
          paidAmountUsd: PRO_PRICE_USD,
          claimUsername: '',
          claimNote: clip(preapprovalData.claimNote || '', 300),
          claimedAt: '',
          paidAt: clip(preapprovalData.paidAt || nowIso, 40),
          expiresAt: clip(preapprovalData.expiresAt || '', 40),
          preapprovalId: preId,
          lastSeenAt: nowIso,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }
      : {
          uid: user.uid,
          email,
          displayName,
          plan: 'free' as const,
          paymentStatus: 'none' as const,
          paymentProvider: 'none' as const,
          paymentRef: '',
          payerHint: '',
          paidAmountUsd: 0,
          claimUsername: '',
          claimNote: '',
          claimedAt: '',
          paidAt: '',
          expiresAt: '',
          lastSeenAt: nowIso,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };

    await setDoc(memberRef, memberPayload);
    return buildSubscriptionFromMember(memberPayload, email);
  } catch (error) {
    console.error('Failed to ensure member record:', error);
    return {
      plan: 'free',
      subscription: {
        plan: 'free',
        paidAmountUsd: 0,
        paymentProvider: 'none',
        paymentRef: '',
        payerHint: '',
        paidAt: '',
        expiresAt: '',
        daysRemaining: null,
        claimStatus: 'none',
      },
    };
  }
}

export async function loadFullFinanceState(
  user: User,
  preferredLanguage: AppLanguage = 'en'
): Promise<FinanceState> {
  const uid = user.uid;
  const basePath = `users/${uid}`;

  try {
    const [memberSub, holdSnap, balSnap, txSnap, indSnap, genSnap, ktSnap] = await Promise.all([
      ensureMemberRecord(user),
      getDocs(query(collection(db, `${basePath}/holdings`), where('ownerUid', '==', uid))),
      getDocs(query(collection(db, `${basePath}/balances`), where('ownerUid', '==', uid))),
      getDocs(query(collection(db, `${basePath}/transactions`), where('ownerUid', '==', uid))),
      getDocs(query(collection(db, `${basePath}/indicators`), where('ownerUid', '==', uid))),
      getDoc(doc(db, `${basePath}/appSettings`, 'general')),
      getDoc(doc(db, `${basePath}/appSettings`, 'khumsTax')),
    ]);

    const holdings: HoldingEntry[] = [];
    holdSnap.forEach((d) => {
      const x = d.data();
      holdings.push({
        id: Number(x.localId) || Number(d.id) || 0,
        symbol: String(x.symbol || ''),
        kind: (VALID_HOLDING_KINDS.has(String(x.kind)) ? x.kind : 'DSE Stock') as HoldingKind,
        units: Number(x.units || 0),
        cost: Number(x.cost || 0),
        price: Number(x.price || 0),
        updated: String(x.updated || ''),
        date: String(x.date || ''),
        source: (VALID_SOURCES.has(String(x.source)) ? x.source : 'DSE') as PriceSource,
        url: String(x.url || ''),
        selector: String(x.selector || ''),
        regex: String(x.regex || ''),
      });
    });

    const balance: BalanceEntry[] = [];
    balSnap.forEach((d) => {
      const x = d.data();
      balance.push({
        id: Number(x.localId) || Number(d.id) || 0,
        section: (VALID_SECTIONS.has(String(x.section))
          ? x.section
          : 'current_asset') as BalanceSection,
        name: String(x.name || ''),
        amount: Number(x.amount || 0),
        date: String(x.date || ''),
        type: (VALID_BALANCE_TYPES.has(String(x.type)) ? x.type : 'Other') as BalanceType,
      });
    });

    const transactions: TransactionEntry[] = [];
    txSnap.forEach((d) => {
      const x = d.data();
      transactions.push({
        id: Number(x.localId) || Number(d.id) || 0,
        date: String(x.date || ''),
        activity: (VALID_ACTIVITIES.has(String(x.activity))
          ? x.activity
          : 'operating') as TransactionActivity,
        category: String(x.category || 'Other'),
        description: String(x.description || ''),
        amount: Number(x.amount || 0),
        receiptId: String(x.receiptId || ''),
        receiptName: String(x.receiptName || ''),
        receiptMime: String(x.receiptMime || ''),
      });
    });

    const indicators: IndicatorEntry[] = [];
    indSnap.forEach((d) => {
      const x = d.data();
      indicators.push({
        id: Number(x.localId) || Number(d.id) || 0,
        name: String(x.name || ''),
        url: String(x.url || ''),
        selector: String(x.selector || ''),
        regex: String(x.regex || ''),
        value: String(x.value || '-'),
        updated: String(x.updated || ''),
      });
    });

    let settings: AppSettings;
    if (genSnap.exists()) {
      const g = genSnap.data();
      settings = {
        currency: 'TZS',
        language: g.language === 'sw' ? 'sw' : 'en',
        target: Number(g.target) > 0 ? Number(g.target) : 100000000,
        autoRefreshOnOpen: Boolean(g.autoRefreshOnOpen ?? true),
        onboardingCompleted:
          typeof g.onboardingCompleted === 'boolean' ? g.onboardingCompleted : false,
        khumsEnabled: typeof g.khumsEnabled === 'boolean' ? g.khumsEnabled : true,
        monthlyFixedExpenses: sanitizeMonthlyFixedExpenses(g.monthlyFixedExpenses),
        plan: memberSub.plan,
        subscription: memberSub.subscription,
        isAdmin: isAdminEmail(user.email),
      };
    } else {
      settings = {
        currency: 'TZS',
        language: preferredLanguage,
        target: 100000000,
        autoRefreshOnOpen: true,
        onboardingCompleted: false,
        khumsEnabled: true,
        monthlyFixedExpenses: DEFAULT_FIXED_EXPENSE_TEMPLATE.map((x) => ({ ...x })),
        plan: memberSub.plan,
        subscription: memberSub.subscription,
        isAdmin: isAdminEmail(user.email),
      };
      await setDoc(doc(db, `${basePath}/appSettings`, 'general'), {
        ownerUid: uid,
        currency: 'TZS',
        language: settings.language,
        target: settings.target,
        autoRefreshOnOpen: settings.autoRefreshOnOpen,
        onboardingCompleted: false,
        khumsEnabled: true,
        monthlyFixedExpenses: settings.monthlyFixedExpenses,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }).catch(() => {
        // Non-fatal first-time seed
      });
    }

    // Seed starter watchlist holdings & indicators once for brand-new users
    if (holdings.length === 0) {
      const batch = writeBatch(db);
      const today = todayIso();
      let idx = 1;
      for (const s of STARTER_WATCHLIST) {
        const entry: HoldingEntry = {
          id: idx,
          symbol: s.symbol,
          kind: s.kind,
          units: 0,
          cost: 0,
          price: 0,
          updated: '',
          date: today,
          source: s.source,
          url: s.url,
          selector: '',
          regex: '',
        };
        holdings.push(entry);
        batch.set(doc(db, `${basePath}/holdings`, String(idx)), {
          ownerUid: uid,
          localId: idx,
          symbol: entry.symbol,
          kind: entry.kind,
          units: 0,
          cost: 0,
          price: 0,
          updated: '',
          date: today,
          source: entry.source,
          url: entry.url,
          selector: '',
          regex: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        idx += 1;
      }
      await batch.commit();
    }

    if (indicators.length === 0) {
      const batch = writeBatch(db);
      let idx = 1;
      for (const s of STARTER_INDICATORS) {
        const entry: IndicatorEntry = {
          id: idx,
          name: s.name,
          url: s.url,
          selector: '',
          regex: s.regex,
          value: '-',
          updated: '',
        };
        indicators.push(entry);
        batch.set(doc(db, `${basePath}/indicators`, String(idx)), {
          ownerUid: uid,
          localId: idx,
          name: entry.name,
          url: entry.url,
          selector: '',
          regex: entry.regex,
          value: '-',
          updated: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        idx += 1;
      }
      await batch.commit();
    }

    let khumsTaxConfig: Partial<KhumsTaxConfig> | undefined;
    if (ktSnap.exists()) {
      const k = ktSnap.data();
      khumsTaxConfig = {
        khumsYearDate: String(k.khumsYearDate || ''),
        khumsMethod: k.khumsMethod,
        khumsBankCash: Number(k.khumsBankCash || 0),
        khumsHandCash: Number(k.khumsHandCash || 0),
        khumsPortfolioValue: Number(k.khumsPortfolioValue || 0),
        khumsConsumablesValue: Number(k.khumsConsumablesValue || 0),
        khumsReceivables: Number(k.khumsReceivables || 0),
        khumsPriorPaidBasis: Number(k.khumsPriorPaidBasis || 0),
        khumsExemptReceipts: Number(k.khumsExemptReceipts || 0),
        khumsMaunahDebt: Number(k.khumsMaunahDebt || 0),
        khumsAnnualNetIncome: Number(k.khumsAnnualNetIncome || 0),
        khumsAnnualMaunahExpense: Number(k.khumsAnnualMaunahExpense || 0),
        traPayFrequency: k.traPayFrequency,
        traEmploymentMode: k.traEmploymentMode,
        traGrossPay: Number(k.traGrossPay || 0),
        traNssfRatePct: Number(k.traNssfRatePct ?? 10),
        traSecondaryIncomeAnnual: Number(k.traSecondaryIncomeAnnual || 0),
        traDseDividendsAnnual: Number(k.traDseDividendsAnnual || 0),
        traUnlistedDividendsAnnual: Number(k.traUnlistedDividendsAnnual || 0),
        traDseCapitalGainsAnnual: Number(k.traDseCapitalGainsAnnual || 0),
        traDseBelow25Pct: Boolean(k.traDseBelow25Pct ?? true),
        traUnlistedCapitalGainsAnnual: Number(k.traUnlistedCapitalGainsAnnual || 0),
        traRentalInterestAnnual: Number(k.traRentalInterestAnnual || 0),
      };
    }

    return rebuildState({
      settings,
      balance,
      transactions,
      holdings,
      indicators,
      khumsTaxConfig,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, basePath);
  }
}

export async function saveGeneralSettingsFs(
  user: User,
  current: FinanceState,
  patch: {
    language?: AppLanguage;
    target?: number;
    autoRefreshOnOpen?: boolean;
    onboardingCompleted?: boolean;
    khumsEnabled?: boolean;
    monthlyFixedExpenses?: MonthlyFixedExpense[];
  }
): Promise<FinanceState> {
  const nextSettings: AppSettings = {
    ...current.settings,
    language: patch.language ? (patch.language === 'sw' ? 'sw' : 'en') : current.settings.language,
    target:
      patch.target !== undefined && Number(patch.target) > 0
        ? Number(patch.target)
        : current.settings.target,
    autoRefreshOnOpen:
      patch.autoRefreshOnOpen !== undefined
        ? Boolean(patch.autoRefreshOnOpen)
        : current.settings.autoRefreshOnOpen,
    onboardingCompleted:
      patch.onboardingCompleted !== undefined
        ? Boolean(patch.onboardingCompleted)
        : current.settings.onboardingCompleted,
    khumsEnabled:
      patch.khumsEnabled !== undefined
        ? Boolean(patch.khumsEnabled)
        : current.settings.khumsEnabled,
    monthlyFixedExpenses:
      patch.monthlyFixedExpenses !== undefined
        ? sanitizeMonthlyFixedExpenses(patch.monthlyFixedExpenses)
        : current.settings.monthlyFixedExpenses,
  };

  const ref = doc(db, `users/${user.uid}/appSettings`, 'general');
  const payload = {
    currency: 'TZS' as const,
    language: nextSettings.language,
    target: nextSettings.target,
    autoRefreshOnOpen: nextSettings.autoRefreshOnOpen,
    onboardingCompleted: nextSettings.onboardingCompleted,
    khumsEnabled: nextSettings.khumsEnabled,
    monthlyFixedExpenses: nextSettings.monthlyFixedExpenses,
  };
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, { ...payload, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, {
        ownerUid: user.uid,
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, ref.path);
  }
  return rebuildState({ ...current, settings: nextSettings });
}

export async function saveKhumsTaxConfigFs(
  user: User,
  current: FinanceState,
  config: KhumsTaxConfig
): Promise<FinanceState> {
  if (current.settings.plan !== 'pro') {
    throw new Error('Khums & TRA Tax tools require FinanceDesk Pro ($5).');
  }
  const n = (v: unknown, max = 1e14) => {
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 ? Math.min(x, max) : 0;
  };
  const payload = {
    khumsYearDate: clip(config.khumsYearDate, 20),
    khumsMethod: (config.khumsMethod === 'income_flow' ? 'income_flow' : 'wealth') as
      | 'wealth'
      | 'income_flow',
    khumsBankCash: n(config.khumsBankCash),
    khumsHandCash: n(config.khumsHandCash),
    khumsPortfolioValue: n(config.khumsPortfolioValue),
    khumsConsumablesValue: n(config.khumsConsumablesValue),
    khumsReceivables: n(config.khumsReceivables),
    khumsPriorPaidBasis: n(config.khumsPriorPaidBasis),
    khumsExemptReceipts: n(config.khumsExemptReceipts),
    khumsMaunahDebt: n(config.khumsMaunahDebt),
    khumsAnnualNetIncome: n(config.khumsAnnualNetIncome),
    khumsAnnualMaunahExpense: n(config.khumsAnnualMaunahExpense),
    traPayFrequency: (config.traPayFrequency === 'annual' ? 'annual' : 'monthly') as
      | 'monthly'
      | 'annual',
    traEmploymentMode: (config.traEmploymentMode === 'resident_secondary' ||
    config.traEmploymentMode === 'non_resident'
      ? config.traEmploymentMode
      : 'resident_primary') as KhumsTaxConfig['traEmploymentMode'],
    traGrossPay: n(config.traGrossPay),
    traNssfRatePct: n(config.traNssfRatePct, 50),
    traSecondaryIncomeAnnual: n(config.traSecondaryIncomeAnnual),
    traDseDividendsAnnual: n(config.traDseDividendsAnnual),
    traUnlistedDividendsAnnual: n(config.traUnlistedDividendsAnnual),
    traDseCapitalGainsAnnual: n(config.traDseCapitalGainsAnnual),
    traDseBelow25Pct: typeof config.traDseBelow25Pct === 'boolean' ? config.traDseBelow25Pct : true,
    traUnlistedCapitalGainsAnnual: n(config.traUnlistedCapitalGainsAnnual),
    traRentalInterestAnnual: n(config.traRentalInterestAnnual),
  };

  const ref = doc(db, `users/${user.uid}/appSettings`, 'khumsTax');
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, { ...payload, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, {
        ownerUid: user.uid,
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, ref.path);
  }
  return rebuildState({ ...current, khumsTaxConfig: payload });
}

export async function saveBalanceEntryFs(
  user: User,
  current: FinanceState,
  payload: {
    date: string;
    section: BalanceSection;
    type: BalanceType;
    name: string;
    amount: number;
  },
  id?: number
): Promise<FinanceState> {
  const localId = id && id > 0 ? id : nextLocalId(current.balance);
  const entry: BalanceEntry = {
    id: localId,
    section: VALID_SECTIONS.has(payload.section) ? payload.section : 'current_asset',
    name: clip(payload.name, 160).trim() || 'Entry',
    amount: Number.isFinite(Number(payload.amount)) ? Number(payload.amount) : 0,
    date: normalizeIsoDate(payload.date),
    type: (VALID_BALANCE_TYPES.has(payload.type) ? payload.type : 'Other') as BalanceType,
  };
  const ref = doc(db, `users/${user.uid}/balances`, String(localId));
  try {
    if (id && id > 0) {
      await updateDoc(ref, {
        section: entry.section,
        name: entry.name,
        amount: entry.amount,
        date: entry.date,
        type: entry.type,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerUid: user.uid,
        localId,
        section: entry.section,
        name: entry.name,
        amount: entry.amount,
        date: entry.date,
        type: entry.type,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, id ? OperationType.UPDATE : OperationType.CREATE, ref.path);
  }

  const nextBalance = id
    ? current.balance.map((b) => (b.id === localId ? entry : b))
    : [...current.balance, entry];
  return rebuildState({ ...current, balance: nextBalance });
}

export async function deleteBalanceEntryFs(
  user: User,
  current: FinanceState,
  id: number
): Promise<FinanceState> {
  const ref = doc(db, `users/${user.uid}/balances`, String(id));
  try {
    await deleteDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, ref.path);
  }
  return rebuildState({ ...current, balance: current.balance.filter((b) => b.id !== id) });
}

export async function transferBetweenBanksFs(
  user: User,
  current: FinanceState,
  payload: { fromBank: string; toBank: string; amount: number; date: string }
): Promise<FinanceState> {
  const fromBank = payload.fromBank.trim();
  const toBank = payload.toBank.trim();
  const amount = Math.abs(Number(payload.amount || 0));
  const date = normalizeIsoDate(payload.date);
  if (!fromBank || !toBank || fromBank.toLowerCase() === toBank.toLowerCase()) {
    throw new Error('Choose two different bank accounts for the transfer.');
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Transfer amount must be greater than zero.');
  }

  const nextBal = [...current.balance];
  const findBank = (name: string) =>
    nextBal.findIndex(
      (b) =>
        b.section === 'current_asset' &&
        b.type === 'Cash in bank' &&
        b.name.toLowerCase() === name.toLowerCase()
    );

  const batch = writeBatch(db);
  const fromIdx = findBank(fromBank);
  if (fromIdx < 0) {
    throw new Error(`Bank account "${fromBank}" not found in Current Assets.`);
  }
  const fromEntry: BalanceEntry = {
    ...nextBal[fromIdx],
    amount: Math.max(0, nextBal[fromIdx].amount - amount),
    date,
  };
  nextBal[fromIdx] = fromEntry;
  batch.update(doc(db, `users/${user.uid}/balances`, String(fromEntry.id)), {
    amount: fromEntry.amount,
    date: fromEntry.date,
    updatedAt: serverTimestamp(),
  });

  const toIdx = findBank(toBank);
  if (toIdx >= 0) {
    const toEntry: BalanceEntry = {
      ...nextBal[toIdx],
      amount: nextBal[toIdx].amount + amount,
      date,
    };
    nextBal[toIdx] = toEntry;
    batch.update(doc(db, `users/${user.uid}/balances`, String(toEntry.id)), {
      amount: toEntry.amount,
      date: toEntry.date,
      updatedAt: serverTimestamp(),
    });
  } else {
    const newId = nextLocalId(nextBal);
    const toEntry: BalanceEntry = {
      id: newId,
      section: 'current_asset',
      name: clip(toBank, 160),
      amount,
      date,
      type: 'Cash in bank',
    };
    nextBal.push(toEntry);
    batch.set(doc(db, `users/${user.uid}/balances`, String(newId)), {
      ownerUid: user.uid,
      localId: newId,
      section: toEntry.section,
      name: toEntry.name,
      amount: toEntry.amount,
      date: toEntry.date,
      type: toEntry.type,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${user.uid}/balances`);
  }
  return rebuildState({ ...current, balance: nextBal });
}

export async function uploadReceiptFs(
  user: User,
  file: File
): Promise<{ receiptId: string; receiptName: string; receiptMime: string }> {
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
  const compressed = await compressFileForFirestore(file, allowed, 'receipt');
  const receiptId = `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const receiptName = clip(file.name, 200) || 'receipt';
  const ref = doc(db, `users/${user.uid}/receipts`, receiptId);
  try {
    await setDoc(ref, {
      ownerUid: user.uid,
      filename: receiptName,
      mimeType: compressed.mimeType,
      dataBase64: compressed.dataBase64,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, ref.path);
  }
  return { receiptId, receiptName, receiptMime: compressed.mimeType };
}

export async function fetchReceiptBlobUrlFs(user: User, receiptId: string): Promise<string> {
  const safeId = receiptId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('Invalid receipt ID.');
  const ref = doc(db, `users/${user.uid}/receipts`, safeId);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    throw new Error('Receipt file was not found in cloud storage.');
  }
  const d = snap.data();
  const blob = dataUrlToBlob(String(d.dataBase64 || ''), String(d.mimeType || 'image/jpeg'));
  return URL.createObjectURL(blob);
}

export async function saveTransactionEntryFs(
  user: User,
  current: FinanceState,
  payload: {
    date: string;
    activity: TransactionActivity;
    category: string;
    description: string;
    amount: number;
    receiptId?: string;
    receiptName?: string;
    receiptMime?: string;
  },
  id?: number
): Promise<FinanceState> {
  const localId = id && id > 0 ? id : nextLocalId(current.transactions);
  const entry: TransactionEntry = {
    id: localId,
    date: normalizeIsoDate(payload.date),
    activity: (VALID_ACTIVITIES.has(payload.activity)
      ? payload.activity
      : 'operating') as TransactionActivity,
    category: clip(payload.category || 'Other', 80).trim() || 'Other',
    description: clip(payload.description, 300),
    amount: Number.isFinite(Number(payload.amount)) ? Number(payload.amount) : 0,
    receiptId: clip(payload.receiptId, 80).replace(/[^a-zA-Z0-9._-]/g, ''),
    receiptName: clip(payload.receiptName, 200),
    receiptMime: clip(payload.receiptMime, 80),
  };
  const ref = doc(db, `users/${user.uid}/transactions`, String(localId));
  try {
    if (id && id > 0) {
      await updateDoc(ref, {
        date: entry.date,
        activity: entry.activity,
        category: entry.category,
        description: entry.description,
        amount: entry.amount,
        receiptId: entry.receiptId,
        receiptName: entry.receiptName,
        receiptMime: entry.receiptMime,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerUid: user.uid,
        localId,
        date: entry.date,
        activity: entry.activity,
        category: entry.category,
        description: entry.description,
        amount: entry.amount,
        receiptId: entry.receiptId,
        receiptName: entry.receiptName,
        receiptMime: entry.receiptMime,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, id ? OperationType.UPDATE : OperationType.CREATE, ref.path);
  }
  const nextTx = id
    ? current.transactions.map((t) => (t.id === localId ? entry : t))
    : [...current.transactions, entry];
  return rebuildState({ ...current, transactions: nextTx });
}

export async function deleteTransactionEntryFs(
  user: User,
  current: FinanceState,
  id: number
): Promise<FinanceState> {
  const target = current.transactions.find((t) => t.id === id);
  const ref = doc(db, `users/${user.uid}/transactions`, String(id));
  try {
    await deleteDoc(ref);
    if (target?.receiptId) {
      await deleteDoc(doc(db, `users/${user.uid}/receipts`, target.receiptId)).catch(() => {
        // Non-fatal orphan cleanup
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, ref.path);
  }
  return rebuildState({
    ...current,
    transactions: current.transactions.filter((t) => t.id !== id),
  });
}

export async function addTransactionsBatchFs(
  user: User,
  current: FinanceState,
  items: Array<{
    date: string;
    activity: TransactionActivity;
    category: string;
    description: string;
    amount: number;
  }>
): Promise<FinanceState> {
  if (!items.length) return current;
  let nextId = nextLocalId(current.transactions);
  const added: TransactionEntry[] = [];
  const batch = writeBatch(db);

  for (const raw of items.slice(0, 400)) {
    const amt = Number(raw.amount);
    if (!Number.isFinite(amt) || amt === 0) continue;
    const entry: TransactionEntry = {
      id: nextId,
      date: normalizeIsoDate(raw.date),
      activity: (VALID_ACTIVITIES.has(raw.activity)
        ? raw.activity
        : 'operating') as TransactionActivity,
      category: clip(raw.category || 'Other', 80).trim() || 'Other',
      description: clip(raw.description, 300),
      amount: amt,
      receiptId: '',
      receiptName: '',
      receiptMime: '',
    };
    added.push(entry);
    batch.set(doc(db, `users/${user.uid}/transactions`, String(nextId)), {
      ownerUid: user.uid,
      localId: nextId,
      date: entry.date,
      activity: entry.activity,
      category: entry.category,
      description: entry.description,
      amount: entry.amount,
      receiptId: '',
      receiptName: '',
      receiptMime: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    nextId += 1;
  }

  if (added.length === 0) return current;
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${user.uid}/transactions`);
  }
  return rebuildState({
    ...current,
    transactions: [...current.transactions, ...added],
  });
}

export async function saveHoldingEntryFs(
  user: User,
  current: FinanceState,
  payload: {
    symbol: string;
    kind: HoldingKind;
    units: number;
    cost: number;
    date: string;
    price: number;
    source: PriceSource;
    url: string;
    selector: string;
    regex: string;
  },
  id?: number
): Promise<FinanceState> {
  const localId = id && id > 0 ? id : nextLocalId(current.holdings);
  const existing = current.holdings.find((h) => h.id === localId);
  const priceNum = Math.max(0, Number(payload.price) || 0);
  const sourceNorm = (VALID_SOURCES.has(payload.source) ? payload.source : 'DSE') as PriceSource;
  const entry: HoldingEntry = {
    id: localId,
    symbol: clip(payload.symbol, 120).trim() || 'UNKNOWN',
    kind: (VALID_HOLDING_KINDS.has(payload.kind) ? payload.kind : 'DSE Stock') as HoldingKind,
    units: Math.max(0, Number(payload.units) || 0),
    cost: Math.max(0, Number(payload.cost) || 0),
    price: priceNum,
    updated:
      priceNum > 0 && (!existing || existing.price !== priceNum)
        ? sourceNorm === 'Fixed'
          ? 'Fixed manual price'
          : nowStamp()
        : existing?.updated || '',
    date: normalizeIsoDate(payload.date),
    source: sourceNorm,
    url: clip(payload.url, 500),
    selector: clip(payload.selector, 200),
    regex: clip(payload.regex, 200),
  };

  const ref = doc(db, `users/${user.uid}/holdings`, String(localId));
  try {
    if (id && id > 0) {
      await updateDoc(ref, {
        symbol: entry.symbol,
        kind: entry.kind,
        units: entry.units,
        cost: entry.cost,
        price: entry.price,
        updated: entry.updated,
        date: entry.date,
        source: entry.source,
        url: entry.url,
        selector: entry.selector,
        regex: entry.regex,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerUid: user.uid,
        localId,
        symbol: entry.symbol,
        kind: entry.kind,
        units: entry.units,
        cost: entry.cost,
        price: entry.price,
        updated: entry.updated,
        date: entry.date,
        source: entry.source,
        url: entry.url,
        selector: entry.selector,
        regex: entry.regex,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, id ? OperationType.UPDATE : OperationType.CREATE, ref.path);
  }
  const nextHoldings = id
    ? current.holdings.map((h) => (h.id === localId ? entry : h))
    : [...current.holdings, entry];
  return rebuildState({ ...current, holdings: nextHoldings });
}

export async function deleteHoldingEntryFs(
  user: User,
  current: FinanceState,
  id: number
): Promise<FinanceState> {
  const ref = doc(db, `users/${user.uid}/holdings`, String(id));
  try {
    await deleteDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, ref.path);
  }
  return rebuildState({ ...current, holdings: current.holdings.filter((h) => h.id !== id) });
}

export async function restoreStarterHoldingsFs(
  user: User,
  current: FinanceState
): Promise<FinanceState> {
  const existingSyms = new Set(current.holdings.map((h) => h.symbol.trim().toLowerCase()));
  let nextId = nextLocalId(current.holdings);
  const today = todayIso();
  const added: HoldingEntry[] = [];
  const batch = writeBatch(db);

  for (const s of STARTER_WATCHLIST) {
    if (existingSyms.has(s.symbol.toLowerCase())) continue;
    const entry: HoldingEntry = {
      id: nextId,
      symbol: s.symbol,
      kind: s.kind,
      units: 0,
      cost: 0,
      price: 0,
      updated: '',
      date: today,
      source: s.source,
      url: s.url,
      selector: '',
      regex: '',
    };
    added.push(entry);
    batch.set(doc(db, `users/${user.uid}/holdings`, String(nextId)), {
      ownerUid: user.uid,
      localId: nextId,
      symbol: entry.symbol,
      kind: entry.kind,
      units: 0,
      cost: 0,
      price: 0,
      updated: '',
      date: today,
      source: entry.source,
      url: entry.url,
      selector: '',
      regex: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    nextId += 1;
  }

  if (added.length === 0) return current;
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${user.uid}/holdings`);
  }
  return rebuildState({ ...current, holdings: [...current.holdings, ...added] });
}

export async function applyHoldingPriceUpdatesFs(
  user: User,
  current: FinanceState,
  updates: Array<{ id: number; price: number; updated: string; source?: PriceSource }>
): Promise<FinanceState> {
  if (!updates.length) return current;
  const map = new Map(updates.map((u) => [u.id, u]));
  const batch = writeBatch(db);
  const nextHoldings = current.holdings.map((h) => {
    const u = map.get(h.id);
    if (!u) return h;
    const nextH: HoldingEntry = {
      ...h,
      price: u.price,
      updated: clip(u.updated, 64),
      source: u.source && VALID_SOURCES.has(u.source) ? u.source : h.source,
    };
    batch.update(doc(db, `users/${user.uid}/holdings`, String(h.id)), {
      price: nextH.price,
      updated: nextH.updated,
      source: nextH.source,
      updatedAt: serverTimestamp(),
    });
    return nextH;
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}/holdings`);
  }
  return rebuildState({ ...current, holdings: nextHoldings });
}

export async function saveIndicatorEntryFs(
  user: User,
  current: FinanceState,
  payload: { name: string; url: string; selector: string; regex: string },
  id?: number
): Promise<FinanceState> {
  const localId = id && id > 0 ? id : nextLocalId(current.indicators);
  const existing = current.indicators.find((i) => i.id === localId);
  const entry: IndicatorEntry = {
    id: localId,
    name: clip(payload.name, 160).trim() || 'Indicator',
    url: clip(payload.url, 500).trim() || 'https://dse.co.tz',
    selector: clip(payload.selector, 200),
    regex: clip(payload.regex, 200),
    value: existing?.value || '-',
    updated: existing?.updated || '',
  };
  const ref = doc(db, `users/${user.uid}/indicators`, String(localId));
  try {
    if (id && id > 0) {
      await updateDoc(ref, {
        name: entry.name,
        url: entry.url,
        selector: entry.selector,
        regex: entry.regex,
        value: entry.value,
        updated: entry.updated,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerUid: user.uid,
        localId,
        name: entry.name,
        url: entry.url,
        selector: entry.selector,
        regex: entry.regex,
        value: '-',
        updated: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, id ? OperationType.UPDATE : OperationType.CREATE, ref.path);
  }
  const nextIndicators = id
    ? current.indicators.map((i) => (i.id === localId ? entry : i))
    : [...current.indicators, entry];
  return rebuildState({ ...current, indicators: nextIndicators });
}

export async function deleteIndicatorEntryFs(
  user: User,
  current: FinanceState,
  id: number
): Promise<FinanceState> {
  const ref = doc(db, `users/${user.uid}/indicators`, String(id));
  try {
    await deleteDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, ref.path);
  }
  return rebuildState({
    ...current,
    indicators: current.indicators.filter((i) => i.id !== id),
  });
}

export async function applyIndicatorUpdatesFs(
  user: User,
  current: FinanceState,
  updates: Array<{ id: number; value: string; updated: string }>
): Promise<FinanceState> {
  if (!updates.length) return current;
  const map = new Map(updates.map((u) => [u.id, u]));
  const batch = writeBatch(db);
  const nextIndicators = current.indicators.map((ind) => {
    const u = map.get(ind.id);
    if (!u) return ind;
    const nextInd: IndicatorEntry = {
      ...ind,
      value: clip(u.value, 80),
      updated: clip(u.updated, 64),
    };
    batch.update(doc(db, `users/${user.uid}/indicators`, String(ind.id)), {
      value: nextInd.value,
      updated: nextInd.updated,
      updatedAt: serverTimestamp(),
    });
    return nextInd;
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}/indicators`);
  }
  return rebuildState({ ...current, indicators: nextIndicators });
}

export async function importBankStatementFs(
  user: User,
  current: FinanceState,
  payload: {
    items: ParsedStatementItem[];
    closingBalanceUpdate?: { bankName: string; amount: number; date: string } | null;
  }
): Promise<{
  imported: { transactions: number; balance: number; holdings: number };
  state: FinanceState;
}> {
  if (current.settings.plan !== 'pro') {
    throw new Error('AI Statement Import requires FinanceDesk Pro ($5).');
  }

  let nextTxId = nextLocalId(current.transactions);
  let nextBalId = nextLocalId(current.balance);
  let nextHoldId = nextLocalId(current.holdings);
  const nextTransactions = [...current.transactions];
  const nextBalance = [...current.balance];
  const nextHoldings = [...current.holdings];
  let txCount = 0;
  let balCount = 0;
  let holdCount = 0;

  const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

  for (const raw of payload.items || []) {
    if (!raw || typeof raw !== 'object') continue;
    const targetSection = String(raw.targetSection || 'cashflow');
    const date = normalizeIsoDate(raw.date);
    const description = clip(raw.description, 300).trim();
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;

    if (targetSection === 'cashflow') {
      const activity = (VALID_ACTIVITIES.has(String(raw.activity))
        ? raw.activity
        : 'operating') as TransactionActivity;
      const category = clip(raw.category || 'Other', 80).trim() || 'Other';
      const direction =
        raw.direction === 'income'
          ? 'income'
          : raw.direction === 'expense'
            ? 'expense'
            : amount < 0
              ? 'expense'
              : 'income';
      const signed = direction === 'expense' ? -Math.abs(amount) : Math.abs(amount);
      const id = nextTxId++;
      const entry: TransactionEntry = {
        id,
        date,
        activity,
        category,
        description,
        amount: signed,
        receiptId: '',
        receiptName: '',
        receiptMime: '',
      };
      nextTransactions.push(entry);
      txCount += 1;
      ops.push((b) =>
        b.set(doc(db, `users/${user.uid}/transactions`, String(id)), {
          ownerUid: user.uid,
          localId: id,
          date: entry.date,
          activity: entry.activity,
          category: entry.category,
          description: entry.description,
          amount: entry.amount,
          receiptId: '',
          receiptName: '',
          receiptMime: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    } else if (targetSection === 'holding') {
      const sym = clip(raw.holdingSymbol || description.slice(0, 24) || 'Holding', 120).trim();
      const kind = (VALID_HOLDING_KINDS.has(String(raw.holdingKind))
        ? raw.holdingKind
        : 'Stock') as HoldingKind;
      const units = Math.max(0, Number(raw.holdingUnits) || 1);
      const cost =
        Number(raw.holdingCost) > 0
          ? Number(raw.holdingCost)
          : units > 0
            ? Math.abs(amount) / units
            : Math.abs(amount);
      const source = (VALID_SOURCES.has(String(raw.holdingSource))
        ? raw.holdingSource
        : 'Yahoo') as PriceSource;
      const id = nextHoldId++;
      const stamp = nowStamp();
      const entry: HoldingEntry = {
        id,
        symbol: sym,
        kind,
        units,
        cost,
        price: cost,
        updated: stamp,
        date,
        source,
        url: '',
        selector: '',
        regex: '',
      };
      nextHoldings.push(entry);
      holdCount += 1;
      ops.push((b) =>
        b.set(doc(db, `users/${user.uid}/holdings`, String(id)), {
          ownerUid: user.uid,
          localId: id,
          symbol: entry.symbol,
          kind: entry.kind,
          units: entry.units,
          cost: entry.cost,
          price: entry.price,
          updated: entry.updated,
          date: entry.date,
          source: entry.source,
          url: '',
          selector: '',
          regex: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    } else if (VALID_SECTIONS.has(targetSection)) {
      const balType = (VALID_BALANCE_TYPES.has(String(raw.balanceType))
        ? raw.balanceType
        : 'Other') as BalanceType;
      const name = clip(description || balType, 160);
      const id = nextBalId++;
      const entry: BalanceEntry = {
        id,
        section: targetSection as BalanceSection,
        name,
        amount: Math.abs(amount),
        date,
        type: balType,
      };
      nextBalance.push(entry);
      balCount += 1;
      ops.push((b) =>
        b.set(doc(db, `users/${user.uid}/balances`, String(id)), {
          ownerUid: user.uid,
          localId: id,
          section: entry.section,
          name: entry.name,
          amount: entry.amount,
          date: entry.date,
          type: entry.type,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    }
  }

  if (payload.closingBalanceUpdate && typeof payload.closingBalanceUpdate === 'object') {
    const bankName = clip(payload.closingBalanceUpdate.bankName, 160).trim();
    const balAmount = Number(payload.closingBalanceUpdate.amount);
    const balDate = normalizeIsoDate(payload.closingBalanceUpdate.date);
    if (bankName && Number.isFinite(balAmount) && balAmount >= 0) {
      const idx = nextBalance.findIndex(
        (b) =>
          b.section === 'current_asset' &&
          b.type === 'Cash in bank' &&
          b.name.toLowerCase() === bankName.toLowerCase()
      );
      if (idx >= 0) {
        const updated: BalanceEntry = { ...nextBalance[idx], amount: balAmount, date: balDate };
        nextBalance[idx] = updated;
        ops.push((b) =>
          b.update(doc(db, `users/${user.uid}/balances`, String(updated.id)), {
            amount: updated.amount,
            date: updated.date,
            updatedAt: serverTimestamp(),
          })
        );
      } else {
        const id = nextBalId++;
        const created: BalanceEntry = {
          id,
          section: 'current_asset',
          name: bankName,
          amount: balAmount,
          date: balDate,
          type: 'Cash in bank',
        };
        nextBalance.push(created);
        balCount += 1;
        ops.push((b) =>
          b.set(doc(db, `users/${user.uid}/balances`, String(id)), {
            ownerUid: user.uid,
            localId: id,
            section: created.section,
            name: created.name,
            amount: created.amount,
            date: created.date,
            type: created.type,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
      }
    }
  }

  // Commit in chunks safely below Firestore's 500-op batch limit
  try {
    for (let i = 0; i < ops.length; i += 400) {
      const batch = writeBatch(db);
      for (const fn of ops.slice(i, i + 400)) fn(batch);
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${user.uid}`);
  }

  return {
    imported: { transactions: txCount, balance: balCount, holdings: holdCount },
    state: rebuildState({
      ...current,
      transactions: nextTransactions,
      balance: nextBalance,
      holdings: nextHoldings,
    }),
  };
}

// ----------------------------------------------------------------------------- Billing & QR
export async function fetchBillingConfigFs(
  user: User,
  currentSettings: AppSettings
): Promise<BillingConfigResponse> {
  const ref = doc(db, 'platformConfig', 'billing');
  let whatsappNumber = DEFAULT_WHATSAPP_NUMBER;
  let paymentInstructions = '';
  let hasQrCode = false;
  let qrUpdatedAt = '';
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const d = snap.data();
      whatsappNumber = String(d.whatsappNumber || DEFAULT_WHATSAPP_NUMBER);
      paymentInstructions = String(d.paymentInstructions || '');
      hasQrCode = Boolean(d.hasQrCode);
      qrUpdatedAt = String(d.qrUpdatedAt || '');
    }
  } catch {
    // Non-fatal default config before admin saves settings
  }

  const memberSub = await ensureMemberRecord(user);
  return {
    priceUsd: PRO_PRICE_USD,
    priceTzsApprox: PRO_PRICE_TZS_APPROX,
    hasQrCode,
    qrUpdatedAt,
    paymentInstructions,
    whatsappNumber,
    plan: memberSub.plan || currentSettings.plan,
    subscription: memberSub.subscription || currentSettings.subscription,
  };
}

export async function fetchQrBlobUrlFs(): Promise<string | null> {
  try {
    const snap = await getDoc(doc(db, 'platformConfig', 'qr'));
    if (!snap.exists()) return null;
    const d = snap.data();
    const b64 = String(d.dataBase64 || '');
    if (!b64) return null;
    const blob = dataUrlToBlob(b64, String(d.mimeType || 'image/png'));
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export async function submitPaymentClaimFs(
  user: User,
  current: FinanceState,
  payload: { username: string; note: string }
): Promise<FinanceState> {
  const username = clip(payload.username, 120).trim();
  const note = clip(payload.note, 300).trim();
  if (!username) throw new Error('Please enter your username.');

  const memberRef = doc(db, 'members', user.uid);
  const nowIso = new Date().toISOString();
  const nextStatus: PaymentClaimStatus =
    current.settings.plan === 'pro' ? 'paid' : 'pending_verification';

  try {
    await ensureMemberRecord(user);
    await updateDoc(memberRef, {
      claimUsername: username,
      claimNote: note,
      claimedAt: nowIso,
      paymentStatus: nextStatus,
      lastSeenAt: nowIso,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, memberRef.path);
  }

  return rebuildState({
    ...current,
    settings: {
      ...current.settings,
      subscription: {
        ...current.settings.subscription,
        claimStatus: nextStatus,
        claimUsername: username,
        claimNote: note,
        claimedAt: nowIso,
      },
    },
  });
}

// ----------------------------------------------------------------------------- Admin Operations
function mapMemberDocToAdminUser(d: Record<string, unknown>): AdminUserRecord {
  const rawPlan = d.plan === 'pro' ? 'pro' : 'free';
  const expiresAt = String(d.expiresAt || '');
  const expired = rawPlan === 'pro' && isIsoExpired(expiresAt);
  const plan: PlanTier = rawPlan === 'pro' && !expired ? 'pro' : 'free';
  const rawStatus = String(d.paymentStatus || 'none');
  const paymentStatus: PaymentClaimStatus =
    plan === 'pro'
      ? 'paid'
      : expired || rawStatus === 'expired'
        ? 'expired'
        : rawStatus === 'pending_verification'
          ? 'pending_verification'
          : 'none';

  return {
    email: String(d.email || ''),
    uid: String(d.uid || ''),
    displayName: String(d.displayName || ''),
    plan,
    paymentStatus,
    paymentProvider: sanitizeProvider(d.paymentProvider),
    paymentRef: String(d.paymentRef || ''),
    payerHint: String(d.payerHint || ''),
    claimUsername: String(d.claimUsername || ''),
    claimNote: String(d.claimNote || ''),
    claimedAt: String(d.claimedAt || ''),
    paidAt: String(d.paidAt || ''),
    expiresAt,
    daysRemaining: plan === 'pro' ? computeDaysRemaining(expiresAt) : expired ? 0 : null,
    lastSeenAt: String(d.lastSeenAt || ''),
    createdAt: String(d.lastSeenAt || d.paidAt || ''),
  };
}

export async function listAdminUsersFs(): Promise<AdminUserRecord[]> {
  const [membersSnap, preSnap] = await Promise.all([
    getDocs(collection(db, 'members')),
    getDocs(collection(db, 'memberPreapprovals')),
  ]);

  const users: AdminUserRecord[] = [];
  const seenEmails = new Set<string>();
  membersSnap.forEach((docSnap) => {
    const rec = mapMemberDocToAdminUser(docSnap.data() as Record<string, unknown>);
    if (rec.email) seenEmails.add(normalizeEmail(rec.email));
    users.push(rec);
  });

  preSnap.forEach((docSnap) => {
    const p = docSnap.data() as Record<string, unknown>;
    const email = normalizeEmail(String(p.email || ''));
    if (!email || seenEmails.has(email)) return;
    const rawPlan = p.plan === 'pro' ? 'pro' : 'free';
    const expiresAt = String(p.expiresAt || '');
    const expired = rawPlan === 'pro' && isIsoExpired(expiresAt);
    const plan: PlanTier = rawPlan === 'pro' && !expired ? 'pro' : 'free';
    users.push({
      email,
      uid: '',
      displayName: '(Pre-approved)',
      plan,
      paymentStatus: plan === 'pro' ? 'paid' : expired ? 'expired' : 'none',
      paymentProvider: sanitizeProvider(p.paymentProvider),
      paymentRef: String(p.paymentRef || ''),
      payerHint: email,
      claimUsername: '',
      claimNote: String(p.claimNote || ''),
      claimedAt: '',
      paidAt: String(p.paidAt || ''),
      expiresAt,
      daysRemaining: plan === 'pro' ? computeDaysRemaining(expiresAt) : expired ? 0 : null,
      lastSeenAt: '',
      createdAt: String(p.paidAt || ''),
    });
  });

  users.sort((a, b) => {
    const rank = (u: AdminUserRecord) =>
      u.paymentStatus === 'pending_verification' ? 0 : u.plan === 'pro' ? 1 : 2;
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    return (b.claimedAt || b.lastSeenAt || '').localeCompare(a.claimedAt || a.lastSeenAt || '');
  });

  return users;
}

export async function fetchAdminOverviewFs(): Promise<{
  users: AdminUserRecord[];
  config: {
    hasQrCode: boolean;
    qrUpdatedAt: string;
    paymentInstructions: string;
    whatsappNumber: string;
  };
}> {
  const [users, billingSnap] = await Promise.all([
    listAdminUsersFs(),
    getDoc(doc(db, 'platformConfig', 'billing')),
  ]);
  const b = billingSnap.exists() ? billingSnap.data() : {};
  return {
    users,
    config: {
      hasQrCode: Boolean(b.hasQrCode),
      qrUpdatedAt: String(b.qrUpdatedAt || ''),
      paymentInstructions: String(b.paymentInstructions || ''),
      whatsappNumber: String(b.whatsappNumber || DEFAULT_WHATSAPP_NUMBER),
    },
  };
}

export async function uploadAdminQrFs(file: File): Promise<void> {
  const allowed = ['image/png', 'image/jpeg', 'image/webp'];
  const compressed = await compressFileForFirestore(file, allowed, 'QR code');
  const nowIso = new Date().toISOString();

  await setDoc(doc(db, 'platformConfig', 'qr'), {
    mimeType: compressed.mimeType,
    dataBase64: compressed.dataBase64,
    updatedAt: serverTimestamp(),
  });

  const cfgRef = doc(db, 'platformConfig', 'billing');
  const cfgSnap = await getDoc(cfgRef);
  const existing = cfgSnap.exists() ? cfgSnap.data() : {};
  await setDoc(cfgRef, {
    whatsappNumber: clip(existing.whatsappNumber || DEFAULT_WHATSAPP_NUMBER, 30),
    paymentInstructions: clip(existing.paymentInstructions || '', 1000),
    hasQrCode: true,
    qrMime: compressed.mimeType,
    qrUpdatedAt: nowIso,
    updatedAt: serverTimestamp(),
  });
}

export async function deleteAdminQrFs(): Promise<void> {
  await deleteDoc(doc(db, 'platformConfig', 'qr')).catch(() => {
    // Already removed
  });
  const cfgRef = doc(db, 'platformConfig', 'billing');
  const cfgSnap = await getDoc(cfgRef);
  const existing = cfgSnap.exists() ? cfgSnap.data() : {};
  await setDoc(cfgRef, {
    whatsappNumber: clip(existing.whatsappNumber || DEFAULT_WHATSAPP_NUMBER, 30),
    paymentInstructions: clip(existing.paymentInstructions || '', 1000),
    hasQrCode: false,
    qrMime: '',
    qrUpdatedAt: new Date().toISOString(),
    updatedAt: serverTimestamp(),
  });
}

export async function saveAdminBillingConfigFs(payload: {
  whatsappNumber: string;
  paymentInstructions: string;
}): Promise<void> {
  const digits = payload.whatsappNumber.replace(/\D/g, '') || DEFAULT_WHATSAPP_NUMBER;
  if (digits.length < 6 || digits.length > 20) {
    throw new Error('Enter a valid WhatsApp phone number including country code (e.g., 255676252116).');
  }
  const cfgRef = doc(db, 'platformConfig', 'billing');
  const cfgSnap = await getDoc(cfgRef);
  const existing = cfgSnap.exists() ? cfgSnap.data() : {};
  await setDoc(cfgRef, {
    whatsappNumber: digits,
    paymentInstructions: clip(payload.paymentInstructions, 1000),
    hasQrCode: Boolean(existing.hasQrCode),
    qrMime: clip(existing.qrMime || '', 40),
    qrUpdatedAt: clip(existing.qrUpdatedAt || '', 40),
    updatedAt: serverTimestamp(),
  });
}

async function findMemberByEmail(email: string): Promise<{ id: string; data: Record<string, unknown> } | null> {
  const target = normalizeEmail(email);
  const snap = await getDocs(collection(db, 'members'));
  let found: { id: string; data: Record<string, unknown> } | null = null;
  snap.forEach((docSnap) => {
    const d = docSnap.data() as Record<string, unknown>;
    if (normalizeEmail(String(d.email || '')) === target) {
      found = { id: docSnap.id, data: d };
    }
  });
  return found;
}

export async function setAdminUserPlanFs(payload: {
  email: string;
  plan: PlanTier;
  paymentRef?: string;
  note?: string;
}): Promise<AdminUserRecord[]> {
  const email = normalizeEmail(payload.email);
  if (!email || !email.includes('@')) {
    throw new Error('Enter a valid customer Google email address.');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + PRO_DURATION_DAYS * DAY_MS).toISOString();
  const refCode = clip(
    payload.paymentRef || `ADM-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    120
  );

  const member = await findMemberByEmail(email);
  if (member) {
    if (payload.plan === 'pro') {
      await updateDoc(doc(db, 'members', member.id), {
        plan: 'pro',
        paymentStatus: 'paid',
        paymentProvider: 'admin_manual',
        paymentRef: refCode,
        payerHint: clip(member.data.claimUsername || email, 80),
        paidAmountUsd: PRO_PRICE_USD,
        claimNote:
          payload.note !== undefined ? clip(payload.note, 300) : clip(member.data.claimNote || '', 300),
        paidAt: nowIso,
        expiresAt: expiresIso,
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'members', member.id), {
        plan: 'free',
        paymentStatus: 'none',
        paymentProvider: 'none',
        paymentRef: '',
        paidAmountUsd: 0,
        paidAt: '',
        expiresAt: '',
        updatedAt: serverTimestamp(),
      });
    }
  } else {
    const preId = await sha256Hex(email);
    const preRef = doc(db, 'memberPreapprovals', preId);
    if (payload.plan === 'pro') {
      await setDoc(preRef, {
        email,
        plan: 'pro',
        paymentProvider: 'admin_manual',
        paymentRef: refCode,
        claimNote: clip(payload.note || '', 300),
        paidAt: nowIso,
        expiresAt: expiresIso,
        updatedAt: serverTimestamp(),
      });
    } else {
      await deleteDoc(preRef).catch(() => {
        // Nothing to remove
      });
    }
  }

  return listAdminUsersFs();
}

export async function extendAdminUserPlanFs(payload: {
  email: string;
  days: number;
  note?: string;
}): Promise<AdminUserRecord[]> {
  const email = normalizeEmail(payload.email);
  if (!email || !email.includes('@')) {
    throw new Error('Enter a valid customer Google email address.');
  }
  const days = Math.min(365, Math.max(1, Math.round(payload.days || PRO_DURATION_DAYS)));
  const nowMs = Date.now();
  const member = await findMemberByEmail(email);

  if (member) {
    const curExpMs = Date.parse(String(member.data.expiresAt || ''));
    const baseMs =
      member.data.plan === 'pro' && Number.isFinite(curExpMs) && curExpMs > nowMs
        ? curExpMs
        : nowMs;
    const nextExpIso = new Date(baseMs + days * DAY_MS).toISOString();
    await updateDoc(doc(db, 'members', member.id), {
      plan: 'pro',
      paymentStatus: 'paid',
      paymentProvider:
        sanitizeProvider(member.data.paymentProvider) === 'none'
          ? 'admin_manual'
          : sanitizeProvider(member.data.paymentProvider),
      paymentRef: clip(
        member.data.paymentRef || `EXT-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        120
      ),
      paidAmountUsd: PRO_PRICE_USD,
      paidAt: clip(member.data.paidAt || new Date(nowMs).toISOString(), 40),
      expiresAt: nextExpIso,
      claimNote:
        payload.note !== undefined ? clip(payload.note, 300) : clip(member.data.claimNote || '', 300),
      updatedAt: serverTimestamp(),
    });
  } else {
    const preId = await sha256Hex(email);
    const preRef = doc(db, 'memberPreapprovals', preId);
    const preSnap = await getDoc(preRef);
    const prev = preSnap.exists() ? (preSnap.data() as Record<string, unknown>) : {};
    const curExpMs = Date.parse(String(prev.expiresAt || ''));
    const baseMs = Number.isFinite(curExpMs) && curExpMs > nowMs ? curExpMs : nowMs;
    const nextExpIso = new Date(baseMs + days * DAY_MS).toISOString();
    await setDoc(preRef, {
      email,
      plan: 'pro',
      paymentProvider: 'admin_manual',
      paymentRef: clip(prev.paymentRef || `EXT-${Math.random().toString(36).slice(2, 8).toUpperCase()}`, 120),
      claimNote: clip(payload.note || prev.claimNote || '', 300),
      paidAt: clip(prev.paidAt || new Date(nowMs).toISOString(), 40),
      expiresAt: nextExpIso,
      updatedAt: serverTimestamp(),
    });
  }

  return listAdminUsersFs();
}
