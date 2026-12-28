import { verifyFirebaseRequest } from '../../_shared/auth';
import { errorResponse, jsonResponse, readJsonBody, type PagesContext } from '../../_shared/http';
import {
  fetchDseBoard,
  fetchStockAnalysisPriceInTzs,
  fetchUttAmisNavs,
  fetchYahooPriceInTzs,
  lookupDseBoardHit,
  matchUttFund,
  normalizeHoldingSource,
  nowStamp,
  resolveInvestingComPrice,
  scrapeGenericPage,
  type BoardMap,
  type UttMap,
} from '../../_shared/market';

interface HoldingInput {
  id: number;
  symbol: string;
  units?: number;
  source?: string;
  url?: string;
  selector?: string;
  regex?: string;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { response } = await verifyFirebaseRequest(context.request);
  if (response) return response;

  let body: { holdings?: HoldingInput[] };
  try {
    body = await readJsonBody<{ holdings?: HoldingInput[] }>(context.request, 2 * 1024 * 1024);
  } catch (e) {
    return errorResponse((e as Error).message || 'Invalid JSON body.', 400);
  }

  const holdings = Array.isArray(body.holdings) ? body.holdings.slice(0, 200) : [];
  const normalized = holdings.map((h) => {
    const rawUrl = String(h.url || '');
    const src = normalizeHoldingSource(h.source, rawUrl);
    return {
      id: Number(h.id) || 0,
      symbol: String(h.symbol || '').trim(),
      units: Number(h.units || 0),
      source: src,
      originalSource: String(h.source || ''),
      url: rawUrl,
      selector: String(h.selector || ''),
      regex: String(h.regex || ''),
    };
  });

  const needsDse = normalized.some((h) => h.source === 'DSE' || h.source === 'Investing.com');
  const needsUtt = normalized.some((h) => h.source === 'UTT AMIS' || h.source === 'Investing.com');

  const [dseResult, uttResult] = await Promise.all([
    needsDse ? fetchDseBoard(true) : Promise.resolve({ board: {} as BoardMap, errors: [] as string[] }),
    needsUtt
      ? fetchUttAmisNavs()
      : Promise.resolve({ funds: {} as UttMap, asOf: '', error: undefined as string | undefined }),
  ]);

  const fxCache = new Map<string, number>();
  const stamp = nowStamp();
  let updatedCount = 0;
  let skippedFixedCount = 0;
  const failed: Array<{ symbol: string; reason: string }> = [];
  const details: Array<{ symbol: string; price: number; source: string }> = [];
  const updates: Array<{ id: number; price: number; updated: string; source?: string }> = [];

  for (const h of normalized) {
    if (h.source === 'Fixed' || h.source === 'Manual') {
      skippedFixedCount += 1;
      continue;
    }

    let px: number | null = null;
    let resolvedSource = h.source;
    let reason = 'Price unavailable';

    try {
      if (h.source === 'DSE') {
        const hit = lookupDseBoardHit(h.symbol, dseResult.board);
        if (hit) {
          px = hit.price;
          resolvedSource = hit.origin;
        } else {
          reason = dseResult.errors.join('; ') || `Ticker ${h.symbol} not found on DSE board`;
        }
      } else if (h.source === 'UTT AMIS') {
        const hit = matchUttFund(h.symbol, uttResult.funds);
        if (hit) {
          px = hit.nav;
          resolvedSource = `UTT AMIS (${hit.asOf || 'NAV'})`;
        } else {
          reason = uttResult.error || `Fund ${h.symbol} not found on UTT AMIS`;
        }
      } else if (h.source === 'Investing.com') {
        const inv = await resolveInvestingComPrice(
          h.symbol,
          h.url,
          dseResult.board,
          uttResult.funds,
          fxCache
        );
        if (inv.price !== null) {
          px = inv.price;
          resolvedSource = inv.sourceLabel || 'Yahoo Finance';
        } else {
          reason = inv.error || 'International lookup failed';
        }
      } else if (h.source === 'Yahoo') {
        const yh = await fetchYahooPriceInTzs(h.symbol, fxCache, h.url);
        if (yh.price !== null) {
          px = yh.price;
          resolvedSource = yh.sourceLabel || 'Yahoo Finance';
        } else {
          reason = yh.error || 'Yahoo Finance lookup failed';
        }
      } else if (h.source === 'StockAnalysis') {
        const sa = await fetchStockAnalysisPriceInTzs(h.symbol, fxCache, h.url);
        if (sa.price !== null) {
          px = sa.price;
          resolvedSource = `StockAnalysis (${sa.resolvedSymbol || h.symbol})`;
        } else {
          reason = sa.error || 'StockAnalysis lookup failed';
        }
      } else if (h.source === 'Web') {
        if (!h.url) {
          reason = 'No URL configured';
        } else {
          const scraped = await scrapeGenericPage(h.url, h.selector, h.regex, h.symbol);
          if (scraped.numeric !== null) {
            px = scraped.numeric;
            resolvedSource = scraped.sourceLabel || 'Web scraper';
          } else {
            reason = scraped.error || 'Could not extract number';
          }
        }
      }
    } catch (e) {
      reason = (e as Error).message;
    }

    if (px !== null && Number.isFinite(px) && px > 0) {
      updatedCount += 1;
      updates.push({
        id: h.id,
        price: px,
        updated: stamp,
        source: h.source !== h.originalSource ? h.source : undefined,
      });
      details.push({ symbol: h.symbol, price: px, source: resolvedSource });
    } else {
      failed.push({ symbol: h.symbol, reason });
    }
  }

  const message =
    `Updated ${updatedCount} live price(s) in TZS` +
    (skippedFixedCount > 0 ? ` · ${skippedFixedCount} fixed holding(s) preserved` : '') +
    (failed.length > 0 ? ` · ${failed.length} failed` : '');

  return jsonResponse({
    updatedCount,
    skippedFixedCount,
    failed,
    details,
    updates,
    message,
  });
}
