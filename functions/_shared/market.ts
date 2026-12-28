const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
  'Accept-Language': 'en-US,en;q=0.9',
};

const VALID_SOURCES = new Set([
  'DSE',
  'UTT AMIS',
  'Fixed',
  'Yahoo',
  'StockAnalysis',
  'Investing.com',
  'Web',
  'Manual',
]);

export type BoardMap = Record<string, { price: number; change?: number; origin: string }>;
export type UttMap = Record<string, { nav: number; sale: number; repurchase: number; asOf: string }>;

const DSE_BOARD_CACHE_TTL_MS = 2 * 60 * 1000;
let dseBoardCache: { board: BoardMap; ts: number } | null = null;

const FX_MEMORY_TTL_MS = 15 * 60 * 1000;
const fxMemoryCache = new Map<string, { rate: number; ts: number }>();

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function nowStamp(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function isIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === 'metadata.google.internal' ||
    h === 'metadata'
  ) {
    return true;
  }

  if (isIpv4(h)) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  }

  if (h.includes(':')) {
    if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
      return true;
    }
  }

  return false;
}

export function validateExternalUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP/HTTPS URLs are permitted.');
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error('Private or local network URLs are not permitted.');
  }
  return parsed;
}

function parseNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/(\d),\s+(?=\d)/g, '$1').replace(/,/g, '');
  const match = cleaned.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const val = Number(match[0]);
  return Number.isFinite(val) ? val : null;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripTagsToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .replace(/(\d),\s+(?=\d)/g, '$1,')
    .trim();
}

function extractTableRows(html: string): string[][] {
  const rows: string[][] = [];
  const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRegex.exec(html)) !== null) {
    const cells: string[] = [];
    const cellRegex = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRegex.exec(rm[1])) !== null) {
      cells.push(stripTagsToText(cm[1]));
    }
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

async function fetchWithTimeout(url: string, timeoutMs = 12000): Promise<Response> {
  return fetch(url, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function parseHisazanguStocksHtml(html: string, originLabel = 'DSE via Hisazangu'): BoardMap {
  const board: BoardMap = {};
  for (const cells of extractTableRows(html)) {
    if (cells.length >= 4) {
      const sym = cells[0].toUpperCase();
      if (!/^[A-Z][A-Z0-9 .&-]{0,24}$/.test(sym) || sym === 'STOCK') continue;
      const priceMatch = cells[2].match(/^([\d,]+(?:\.\d+)?)/);
      if (!priceMatch) continue;
      const price = parseNumber(priceMatch[1]);
      if (price !== null && price > 0 && !board[sym]) {
        const changeVal = parseNumber(cells[3]);
        board[sym] = {
          price,
          change: changeVal !== null ? changeVal : undefined,
          origin: originLabel,
        };
      }
    }
  }
  return board;
}

function parseDseHtmlMultiStrategy(html: string, originLabel: string): BoardMap {
  const board: BoardMap = {};
  for (const rawCells of extractTableRows(html)) {
    const cells = rawCells.filter(Boolean);
    if (cells.length >= 2) {
      const sym = cells[0].toUpperCase();
      if (/^[A-Z][A-Z0-9 .&-]{1,22}$/.test(sym)) {
        const numericCells = cells
          .slice(1)
          .filter((c) => /^[\d,]+(?:\.\d+)?$/.test(c))
          .map((c) => parseNumber(c))
          .filter((n): n is number => n !== null && n > 0);
        if (numericCells.length > 0) {
          board[sym] = { price: numericCells[numericCells.length - 1], origin: originLabel };
        }
      }
    }
  }

  const text = stripTagsToText(html);
  const entryRegex =
    /\b([A-Z][A-Z0-9&-]{1,18}(?:\s+[A-Z0-9&-]{1,12}){0,2})\s+([\d,]+(?:\.\d+)?)\s+([+-]?[\d.]+\s*%)/g;
  let match: RegExpExecArray | null;
  while ((match = entryRegex.exec(text)) !== null) {
    const sym = match[1].trim().toUpperCase();
    const price = parseNumber(match[2]);
    if (sym && price !== null && price > 0 && !board[sym]) {
      board[sym] = { price, origin: originLabel };
    }
  }
  return board;
}

function applyDseBoardAliases(board: BoardMap): void {
  if (board['TCCL'] && !board['SIMBA']) board['SIMBA'] = { ...board['TCCL'] };
  else if (board['SIMBA'] && !board['TCCL']) board['TCCL'] = { ...board['SIMBA'] };

  if (board['ZAN TIMIZA ETF'] && !board['ZAN-TIMIZA-ETF']) {
    board['ZAN-TIMIZA-ETF'] = { ...board['ZAN TIMIZA ETF'] };
  } else if (board['ZAN-TIMIZA-ETF'] && !board['ZAN TIMIZA ETF']) {
    board['ZAN TIMIZA ETF'] = { ...board['ZAN-TIMIZA-ETF'] };
  }

  if (board['IEACLC-ETF'] && !board['IEACLC']) {
    board['IEACLC'] = { ...board['IEACLC-ETF'] };
  }
}

export function lookupDseBoardHit(symbol: string, board: BoardMap) {
  const clean = symbol.trim().toUpperCase();
  if (!clean) return undefined;
  return (
    board[clean] ||
    board[clean.replace(/\s+/g, '-')] ||
    board[clean.replace(/-/g, ' ')]
  );
}

export async function fetchDseBoard(
  forceRefresh = false
): Promise<{ board: BoardMap; errors: string[] }> {
  if (!forceRefresh && dseBoardCache && Date.now() - dseBoardCache.ts < DSE_BOARD_CACHE_TTL_MS) {
    return { board: dseBoardCache.board, errors: [] };
  }

  const board: BoardMap = {};
  const sourceErrors: string[] = [];

  const [jsonRes, allEqRes, homeRes, hisaRes] = await Promise.allSettled([
    fetchWithTimeout('https://dse.co.tz/api/get/live/market/prices', 6500),
    fetchWithTimeout('https://dse.co.tz/en/all-equities', 6500),
    fetchWithTimeout('https://dse.co.tz/en', 6500),
    fetchWithTimeout('https://hisazangu.com/stocks', 8000),
  ]);

  if (jsonRes.status === 'fulfilled' && jsonRes.value.ok) {
    try {
      const payload = (await jsonRes.value.json()) as {
        data?: Array<{ company?: string; price?: number | string; change?: number | string }>;
      };
      if (Array.isArray(payload.data)) {
        for (const item of payload.data) {
          const sym = String(item.company || '').trim().toUpperCase();
          const price = Number(item.price);
          if (sym && Number.isFinite(price) && price > 0) {
            board[sym] = {
              price,
              change: Number.isFinite(Number(item.change)) ? Number(item.change) : undefined,
              origin: 'DSE Live API',
            };
          }
        }
      }
    } catch (e) {
      sourceErrors.push(`DSE Live API: ${(e as Error).message}`);
    }
  } else {
    sourceErrors.push('DSE Live API unreachable');
  }

  for (const [label, res] of [
    ['DSE Equities Board', allEqRes],
    ['DSE Home Board', homeRes],
  ] as const) {
    if (res.status === 'fulfilled' && res.value.ok) {
      try {
        const html = await res.value.text();
        const parsed = parseDseHtmlMultiStrategy(html, label);
        for (const [k, v] of Object.entries(parsed)) {
          if (!board[k]) board[k] = v;
        }
      } catch (e) {
        sourceErrors.push(`${label}: ${(e as Error).message}`);
      }
    }
  }

  if (hisaRes.status === 'fulfilled' && hisaRes.value.ok) {
    try {
      const html = await hisaRes.value.text();
      const parsed = parseHisazanguStocksHtml(html, 'DSE via Hisazangu');
      for (const [k, v] of Object.entries(parsed)) {
        if (!board[k]) board[k] = v;
      }
    } catch (e) {
      sourceErrors.push(`Hisazangu DSE Feed: ${(e as Error).message}`);
    }
  }

  applyDseBoardAliases(board);

  if (Object.keys(board).length > 0) {
    dseBoardCache = { board, ts: Date.now() };
    return { board, errors: [] };
  }
  return { board, errors: sourceErrors };
}

export async function fetchUttAmisNavs(): Promise<{ funds: UttMap; asOf: string; error?: string }> {
  const funds: UttMap = {};
  let asOf = '';

  const targets = [
    'https://uttamis.co.tz/uttamis2023/uttz/public/index.php',
    'https://uttamis.co.tz/fund-performance',
    'https://uttamis.co.tz/',
  ];
  const fundNames = [
    'Umoja Fund',
    'Wekeza Maisha Fund',
    'Watoto Fund',
    'Jikimu Fund',
    'Liquid Fund',
    'Bond Fund',
  ];

  for (const targetUrl of targets) {
    try {
      const res = await fetchWithTimeout(targetUrl, 9000);
      if (!res.ok) continue;
      const html = await res.text();
      const cleanText = stripTagsToText(html);

      for (const fundName of fundNames) {
        const escaped = fundName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rxPrimary = new RegExp(
          `${escaped}\\s+Date:\\s*(.+?)\\s+Net Asset Value \\(Tsh\\)\\s+Outstanding Number of Units \\(Tsh\\)\\s+Net Asset Value Per Unit \\(Tsh\\)\\s+Sale Price Per Unit \\(Tsh\\)\\s+Repurchase Price Per Unit \\(Tsh\\)\\s+([\\d,]+\\.\\d+)\\s+([\\d,]+\\.\\d+)\\s+([\\d,]+\\.\\d+)\\s+([\\d,]+\\.\\d+)\\s+([\\d,]+\\.\\d+)`,
          'i'
        );
        const m = cleanText.match(rxPrimary);
        if (m) {
          const dateStr = m[1].trim();
          const nav = parseNumber(m[4]);
          const sale = parseNumber(m[5]);
          const repurchase = parseNumber(m[6]);
          if (nav !== null && nav > 0) {
            asOf = asOf || dateStr;
            funds[fundName.toUpperCase()] = {
              nav,
              sale: sale ?? nav,
              repurchase: repurchase ?? nav,
              asOf: dateStr,
            };
            continue;
          }
        }

        const rxFallback = new RegExp(
          `${escaped}[^\\d]{0,160}([\\d,]+\\.\\d{2,4})\\s+([\\d,]+\\.\\d{2,4})\\s+([\\d,]+\\.\\d{2,4})\\s+([\\d,]+\\.\\d{2,4})`,
          'i'
        );
        const mf = cleanText.match(rxFallback);
        if (mf) {
          const nav = parseNumber(mf[3]);
          const sale = parseNumber(mf[4]);
          if (nav !== null && nav > 0 && nav < 100000) {
            funds[fundName.toUpperCase()] = {
              nav,
              sale: sale ?? nav,
              repurchase: nav,
              asOf: asOf || todayIso(),
            };
          }
        }
      }

      if (Object.keys(funds).length > 0) return { funds, asOf };
    } catch {
      // Try next URL
    }
  }

  return { funds, asOf, error: 'Could not locate UTT AMIS NAV table on uttamis.co.tz' };
}

export function matchUttFund(symbol: string, funds: UttMap) {
  const s = symbol.toLowerCase();
  if (s.includes('liquid')) return funds['LIQUID FUND'];
  if (s.includes('umoja')) return funds['UMOJA FUND'];
  if (s.includes('wekeza')) return funds['WEKEZA MAISHA FUND'];
  if (s.includes('watoto')) return funds['WATOTO FUND'];
  if (s.includes('jikimu')) return funds['JIKIMU FUND'];
  if (s.includes('bond')) return funds['BOND FUND'];
  return undefined;
}

const DSE_INVESTING_SLUGS: Array<[RegExp, string]> = [
  [/\bcrdb\b/i, 'CRDB'],
  [/\bnmb\b/i, 'NMB'],
  [/\bvodacom\b|\bvoda\b/i, 'VODA'],
  [/tanzania-?breweries|\btbl\b/i, 'TBL'],
  [/portland-?cement|twiga|\btpcc\b/i, 'TPCC'],
  [/tanga-?cement|\bsimba\b/i, 'SIMBA'],
  [/swissport|\bswis\b/i, 'SWIS'],
  [/precision-?air|\bpal\b/i, 'PAL'],
  [/dar-?es-?salaam-?stock|\bdse\b/i, 'DSE'],
  [/east-?african-?breweries|\beabl\b/i, 'EABL'],
  [/kenya-?airways|\bka\b/i, 'KA'],
  [/\bkcb\b/i, 'KCB'],
  [/jubilee|\bjhl\b/i, 'JHL'],
  [/nation-?media|\bnmg\b/i, 'NMG'],
  [/\bdcb\b/i, 'DCB'],
  [/maendeleo|\bmbp\b/i, 'MBP'],
  [/mwalimu|\bmcb\b/i, 'MCB'],
  [/mucoba/i, 'MUCOBA'],
  [/yetu/i, 'YETU'],
  [/tanzania-?cigarette|\btcc\b/i, 'TCC'],
  [/\btol\b/i, 'TOL'],
  [/tatepa|\bttp\b/i, 'TTP'],
  [/afriprise/i, 'AFRIPRISE'],
  [/nicol|\bnico\b/i, 'NICO'],
  [/mkombozi|\bmkcb\b/i, 'MKCB'],
  [/ieaclc|itrust.*etf/i, 'IEACLC-ETF'],
  [/vertex/i, 'VERTEX-ETF'],
  [/zan.*timiza/i, 'ZAN TIMIZA ETF'],
];

function extractInvestingSlug(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    const segs = u.pathname.split('/').filter(Boolean);
    return (segs[segs.length - 1] || '').replace(/-historical-data$/i, '');
  } catch {
    return '';
  }
}

function resolveDseTickerFromHints(symbol: string, rawUrl: string, board: BoardMap): string | null {
  const cleanSym = symbol.trim().toUpperCase();
  if (cleanSym && board[cleanSym]) return cleanSym;
  const slug = extractInvestingSlug(rawUrl);
  const combined = `${symbol} ${slug}`;
  for (const [rx, ticker] of DSE_INVESTING_SLUGS) {
    if (rx.test(combined) && board[ticker]) return ticker;
  }
  return null;
}

function normalizeCurrencySubunit(
  rawPrice: number,
  rawCurrency?: string
): { price: number; currency: string } {
  const ccyRaw = (rawCurrency || 'USD').trim();
  if (ccyRaw === 'GBp' || ccyRaw === 'GBX') return { price: rawPrice / 100, currency: 'GBP' };
  if (ccyRaw === 'ZAc' || ccyRaw === 'ZAC') return { price: rawPrice / 100, currency: 'ZAR' };
  if (ccyRaw === 'ILA') return { price: rawPrice / 100, currency: 'ILS' };
  if (ccyRaw === 'USX') return { price: rawPrice / 100, currency: 'USD' };
  return { price: rawPrice, currency: ccyRaw.toUpperCase() || 'USD' };
}

function extractTickerFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    const segs = u.pathname.split('/').filter(Boolean);
    if (host.includes('finance.yahoo.com')) {
      const idx = segs.findIndex((s) => s.toLowerCase() === 'quote');
      if (idx >= 0 && segs[idx + 1]) return decodeURIComponent(segs[idx + 1]).trim();
    }
    if (host.includes('stockanalysis.com')) {
      if (segs[0] === 'quote' && segs[1] && segs[2]) {
        const ex = segs[1].toLowerCase();
        const tkr = segs[2].toUpperCase();
        if (ex === 'lon') return `${tkr}.L`;
        if (ex === 'tsx') return `${tkr}.TO`;
        if (ex === 'asx') return `${tkr}.AX`;
        return tkr;
      }
      if ((segs[0] === 'stocks' || segs[0] === 'etf') && segs[1]) return segs[1].toUpperCase();
    }
    if (host.includes('investing.com')) {
      return (segs[segs.length - 1] || '').replace(/-historical-data$/i, '');
    }
  } catch {
    return '';
  }
  return '';
}

function cacheFxRate(ccy: string, rate: number, fxCache: Map<string, number>): void {
  if (!Number.isFinite(rate) || rate <= 0) return;
  fxCache.set(ccy, rate);
  fxMemoryCache.set(ccy, { rate, ts: Date.now() });
}

async function fetchUsdRatesFromFallbackApis(): Promise<Record<string, number> | null> {
  const sources: Array<() => Promise<Record<string, number> | null>> = [
    async () => {
      const res = await fetchWithTimeout('https://open.er-api.com/v6/latest/USD', 7000);
      if (!res.ok) return null;
      const data = (await res.json()) as { rates?: Record<string, number> };
      return data.rates && data.rates.TZS > 0 ? data.rates : null;
    },
    async () => {
      const res = await fetchWithTimeout(
        'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
        7000
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { usd?: Record<string, number> };
      if (!data.usd || !(data.usd.tzs > 0)) return null;
      const out: Record<string, number> = { USD: 1 };
      for (const [k, v] of Object.entries(data.usd)) {
        if (typeof v === 'number' && v > 0) out[k.toUpperCase()] = v;
      }
      return out;
    },
    async () => {
      const res = await fetchWithTimeout('https://api.exchangerate-api.com/v4/latest/USD', 7000);
      if (!res.ok) return null;
      const data = (await res.json()) as { rates?: Record<string, number> };
      return data.rates && data.rates.TZS > 0 ? data.rates : null;
    },
  ];
  for (const fn of sources) {
    try {
      const rates = await fn();
      if (rates) return rates;
    } catch {
      // Try next
    }
  }
  return null;
}

async function fetchYahooChartRaw(
  symbol: string
): Promise<{ price: number | null; currency?: string; error?: string }> {
  let lastErr = 'Yahoo Finance unavailable';
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      const res = await fetchWithTimeout(
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`,
        8500
      );
      if (!res.ok) {
        lastErr = `Yahoo Finance HTTP ${res.status}`;
        continue;
      }
      const data = (await res.json()) as {
        chart?: {
          result?: Array<{
            meta?: { regularMarketPrice?: number; chartPreviousClose?: number; currency?: string };
            indicators?: { quote?: Array<{ close?: Array<number | null> }> };
          }>;
        };
      };
      const result = data.chart?.result?.[0];
      const currency = result?.meta?.currency;
      const reg = result?.meta?.regularMarketPrice;
      if (typeof reg === 'number' && reg > 0) return { price: reg, currency };
      const closes = (result?.indicators?.quote?.[0]?.close || []).filter(
        (v): v is number => typeof v === 'number' && v > 0
      );
      if (closes.length > 0) return { price: closes[closes.length - 1], currency };
      const prevClose = result?.meta?.chartPreviousClose;
      if (typeof prevClose === 'number' && prevClose > 0) return { price: prevClose, currency };
      lastErr = 'No price returned by Yahoo Finance';
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  return { price: null, error: lastErr };
}

export async function fetchFxToTzs(
  fromCurrency: string,
  fxCache: Map<string, number>
): Promise<number | null> {
  const ccy = fromCurrency.trim().toUpperCase();
  if (!ccy || ccy === 'TZS') return 1;
  if (fxCache.has(ccy)) return fxCache.get(ccy)!;

  const mem = fxMemoryCache.get(ccy);
  if (mem && Date.now() - mem.ts < FX_MEMORY_TTL_MS && mem.rate > 0) {
    fxCache.set(ccy, mem.rate);
    return mem.rate;
  }

  const direct = await fetchYahooChartRaw(`${ccy}TZS=X`);
  if (direct.price !== null && direct.price > 0) {
    cacheFxRate(ccy, direct.price, fxCache);
    return direct.price;
  }

  let usdToTzs = fxCache.get('USD') ?? null;
  if (!usdToTzs) {
    const yhUsd = await fetchYahooChartRaw('USDTZS=X');
    if (yhUsd.price !== null && yhUsd.price > 0) {
      usdToTzs = yhUsd.price;
      cacheFxRate('USD', usdToTzs, fxCache);
    }
  }
  if (usdToTzs && usdToTzs > 0) {
    if (ccy === 'USD') return usdToTzs;
    const usdToCcy = await fetchYahooChartRaw(`USD${ccy}=X`);
    if (usdToCcy.price && usdToCcy.price > 0) {
      const rate = usdToTzs / usdToCcy.price;
      cacheFxRate(ccy, rate, fxCache);
      return rate;
    }
  }

  const usdRates = await fetchUsdRatesFromFallbackApis();
  if (usdRates && usdRates.TZS > 0) {
    const tzsPerUsd = usdRates.TZS;
    cacheFxRate('USD', tzsPerUsd, fxCache);
    for (const [k, perUsd] of Object.entries(usdRates)) {
      if (k !== 'TZS' && typeof perUsd === 'number' && perUsd > 0) {
        cacheFxRate(k.toUpperCase(), tzsPerUsd / perUsd, fxCache);
      }
    }
    const resolved = fxCache.get(ccy);
    if (resolved && resolved > 0) return resolved;
  }
  return null;
}

export async function fetchStockAnalysisPriceInTzs(
  symbol: string,
  fxCache: Map<string, number>,
  explicitUrl = ''
): Promise<{
  price: number | null;
  resolvedSymbol?: string;
  nativePrice?: number;
  nativeCurrency?: string;
  fxRate?: number;
  error?: string;
}> {
  const hint = extractTickerFromUrl(explicitUrl);
  const sym = (symbol.trim() || hint).toLowerCase().replace(/[^a-z0-9.-]/g, '');
  const urls: string[] = [];
  if (explicitUrl && /stockanalysis\.com/i.test(explicitUrl)) urls.push(explicitUrl.trim());
  if (sym) {
    if (sym.endsWith('.l')) {
      urls.push(`https://stockanalysis.com/quote/lon/${encodeURIComponent(sym.slice(0, -2))}/`);
    } else if (sym.endsWith('.to')) {
      urls.push(`https://stockanalysis.com/quote/tsx/${encodeURIComponent(sym.slice(0, -3))}/`);
    } else {
      const base = sym.replace(/\.[a-z]+$/, '');
      urls.push(
        `https://stockanalysis.com/stocks/${encodeURIComponent(base)}/`,
        `https://stockanalysis.com/etf/${encodeURIComponent(base)}/`
      );
    }
  }

  let lastErr = 'Ticker not found on StockAnalysis';
  for (const candidateUrl of urls) {
    try {
      validateExternalUrl(candidateUrl);
      const res = await fetchWithTimeout(candidateUrl, 8000);
      if (!res.ok) {
        lastErr = `StockAnalysis HTTP ${res.status}`;
        continue;
      }
      const html = await res.text();
      const domMatch = html.match(/text-4xl\s+font-bold[^>]*>([^<]+)</i);
      const domText = domMatch ? decodeHtmlEntities(domMatch[1]).trim() : '';
      const domPx = parseNumber(domText);
      const svelteMatch =
        html.match(/\bp(?:rice)?\s*:\s*(\d+(?:\.\d+)?)/i) ||
        html.match(/"price"\s*:\s*([\d.]+)/);
      const ccyMatch = html.match(/["']?currency["']?\s*:\s*["']([A-Za-z]{3})["']/i);
      const rawPx =
        domPx !== null && domPx > 0 ? domPx : svelteMatch ? parseNumber(svelteMatch[1]) : null;
      if (rawPx !== null && rawPx > 0) {
        const currency = (
          ccyMatch?.[1] ||
          (domText.includes('£') ? 'GBP' : domText.includes('€') ? 'EUR' : 'USD')
        ).toUpperCase();
        const norm = normalizeCurrencySubunit(rawPx, currency);
        const fx = await fetchFxToTzs(norm.currency, fxCache);
        if (fx === null || fx <= 0) {
          return { price: null, error: `Could not convert ${norm.currency} to TZS` };
        }
        return {
          price: Math.round(norm.price * fx * 100) / 100,
          resolvedSymbol: symbol.trim().toUpperCase() || extractTickerFromUrl(candidateUrl),
          nativePrice: norm.price,
          nativeCurrency: norm.currency,
          fxRate: fx,
        };
      }
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  return { price: null, error: lastErr };
}

export async function fetchYahooPriceInTzs(
  symbolOrQuery: string,
  fxCache: Map<string, number>,
  urlOrSlugHint = ''
): Promise<{
  price: number | null;
  resolvedSymbol?: string;
  nativePrice?: number;
  nativeCurrency?: string;
  fxRate?: number;
  sourceLabel?: string;
  error?: string;
}> {
  const urlTicker = extractTickerFromUrl(urlOrSlugHint);
  const directSym = symbolOrQuery.trim();
  const candidates: string[] = [];
  if (urlTicker && !urlTicker.includes(' ') && !urlTicker.includes('-')) {
    candidates.push(urlTicker);
  }
  if (directSym && !directSym.includes(' ')) {
    if (!candidates.includes(directSym.toUpperCase())) candidates.push(directSym.toUpperCase());
    if (!candidates.includes(directSym)) candidates.push(directSym);
  }

  let lastErr = 'No matching Yahoo Finance ticker found';
  const tryCandidates = async (list: string[]) => {
    for (const cand of list) {
      const raw = await fetchYahooChartRaw(cand);
      if (raw.price !== null && raw.price > 0) {
        const norm = normalizeCurrencySubunit(raw.price, raw.currency);
        if (norm.currency === 'TZS') {
          return {
            price: norm.price,
            resolvedSymbol: cand,
            nativePrice: norm.price,
            nativeCurrency: 'TZS',
            fxRate: 1,
            sourceLabel: `Yahoo Finance (${cand})`,
          };
        }
        const fx = await fetchFxToTzs(norm.currency, fxCache);
        if (fx !== null && fx > 0) {
          return {
            price: Math.round(norm.price * fx * 100) / 100,
            resolvedSymbol: cand,
            nativePrice: norm.price,
            nativeCurrency: norm.currency,
            fxRate: fx,
            sourceLabel: `Yahoo Finance (${cand}, ${norm.currency}->TZS)`,
          };
        }
        lastErr = `Could not convert ${norm.currency} to TZS`;
      } else if (raw.error) {
        lastErr = raw.error;
      }
    }
    return null;
  };

  if (candidates.length > 0) {
    const hit = await tryCandidates(candidates.slice(0, 3));
    if (hit) return hit;
  }

  const searched: string[] = [];
  const queries = [
    directSym,
    urlTicker.replace(/-/g, ' '),
    urlOrSlugHint && !urlOrSlugHint.startsWith('http') ? urlOrSlugHint.replace(/-/g, ' ') : '',
  ].filter((q) => q && q.trim().length >= 2);

  for (const q of queries) {
    try {
      const sRes = await fetchWithTimeout(
        `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=6&newsCount=0`,
        7000
      );
      if (sRes.ok) {
        const sData = (await sRes.json()) as {
          quotes?: Array<{ symbol?: string; quoteType?: string }>;
        };
        for (const quote of sData.quotes || []) {
          if (quote.symbol && !candidates.includes(quote.symbol) && !searched.includes(quote.symbol)) {
            searched.push(quote.symbol);
          }
        }
      }
    } catch {
      // Ignore search failures
    }
  }

  if (searched.length > 0) {
    const hit = await tryCandidates(searched.slice(0, 4));
    if (hit) return hit;
  }

  const sa = await fetchStockAnalysisPriceInTzs(
    candidates[0] || searched[0] || directSym || urlTicker,
    fxCache,
    urlOrSlugHint
  );
  if (sa.price !== null) {
    return { ...sa, sourceLabel: `StockAnalysis (${sa.resolvedSymbol || directSym})` };
  }
  return { price: null, error: lastErr };
}

export async function resolveInvestingComPrice(
  symbol: string,
  rawUrl: string,
  dseBoard: BoardMap,
  uttFunds: UttMap,
  fxCache: Map<string, number>
): Promise<{ price: number | null; sourceLabel?: string; error?: string }> {
  const dseTicker = resolveDseTickerFromHints(symbol, rawUrl, dseBoard);
  if (dseTicker && dseBoard[dseTicker]) {
    return {
      price: dseBoard[dseTicker].price,
      sourceLabel: `${dseBoard[dseTicker].origin} (${dseTicker})`,
    };
  }
  const slug = extractInvestingSlug(rawUrl);
  const uttHit = matchUttFund(`${symbol} ${slug}`, uttFunds);
  if (uttHit) {
    return { price: uttHit.nav, sourceLabel: `UTT AMIS (${uttHit.asOf || 'NAV'})` };
  }
  const yh = await fetchYahooPriceInTzs(symbol, fxCache, slug || rawUrl);
  if (yh.price !== null) {
    return {
      price: yh.price,
      sourceLabel: yh.sourceLabel || `Yahoo Finance (${yh.resolvedSymbol || symbol})`,
    };
  }
  return { price: null, error: yh.error || 'Could not resolve international quote.' };
}

export function normalizeHoldingSource(rawSource: unknown, rawUrl: string): string {
  const src = typeof rawSource === 'string' && VALID_SOURCES.has(rawSource) ? rawSource : 'DSE';
  const u = rawUrl.trim().toLowerCase();
  if ((src === 'Web' || src === 'Investing.com') && u) {
    if (u.includes('stockanalysis.com')) return 'StockAnalysis';
    if (u.includes('investing.com') || u.includes('finance.yahoo.com')) return 'Yahoo';
  }
  return src;
}

export async function scrapeGenericPage(
  rawUrl: string,
  _selector = '',
  regex = '',
  symbolHint = ''
): Promise<{ raw: string | null; numeric: number | null; sourceLabel?: string; error?: string }> {
  const parsed = validateExternalUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const fxCache = new Map<string, number>();

  if (host === 'investing.com' || host.endsWith('.investing.com')) {
    const [dse, utt] = await Promise.all([fetchDseBoard(), fetchUttAmisNavs()]);
    const inv = await resolveInvestingComPrice(symbolHint, rawUrl, dse.board, utt.funds, fxCache);
    if (inv.price !== null && inv.price > 0) {
      return {
        raw: `TZS ${inv.price.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
        numeric: inv.price,
        sourceLabel: inv.sourceLabel || 'Yahoo Finance',
      };
    }
    return { raw: null, numeric: null, error: inv.error || 'Could not resolve Investing.com quote' };
  }
  if (host === 'finance.yahoo.com' || host.endsWith('.finance.yahoo.com')) {
    const yh = await fetchYahooPriceInTzs(symbolHint, fxCache, rawUrl);
    if (yh.price !== null && yh.price > 0) {
      return {
        raw: `TZS ${yh.price.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
        numeric: yh.price,
        sourceLabel: yh.sourceLabel || 'Yahoo Finance',
      };
    }
    return { raw: null, numeric: null, error: yh.error || 'Yahoo Finance quote failed' };
  }
  if (host === 'stockanalysis.com' || host.endsWith('.stockanalysis.com')) {
    const sa = await fetchStockAnalysisPriceInTzs(symbolHint, fxCache, rawUrl);
    if (sa.price !== null && sa.price > 0) {
      return {
        raw: `TZS ${sa.price.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
        numeric: sa.price,
        sourceLabel: `StockAnalysis (${sa.resolvedSymbol || symbolHint || 'Quote'})`,
      };
    }
    return { raw: null, numeric: null, error: sa.error || 'StockAnalysis quote failed' };
  }

  const res = await fetchWithTimeout(parsed.toString(), 10000);
  if (!res.ok) {
    return { raw: null, numeric: null, error: `HTTP ${res.status} from ${parsed.hostname}` };
  }
  const html = await res.text();
  const text = stripTagsToText(html);
  if (!text) return { raw: null, numeric: null, error: 'Page contained no readable text.' };

  let pattern: RegExp;
  try {
    pattern = regex.trim() ? new RegExp(regex.trim(), 'i') : /-?\d[\d,]*\.?\d*/;
  } catch {
    return { raw: null, numeric: null, error: 'Invalid regex pattern.' };
  }
  const match = text.match(pattern);
  if (!match) return { raw: null, numeric: null, error: 'Pattern matched no value.' };
  const extracted = (match[1] ?? match[0]).trim();
  return { raw: extracted, numeric: parseNumber(extracted) };
}
