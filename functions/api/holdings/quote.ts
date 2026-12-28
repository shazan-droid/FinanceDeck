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
  resolveInvestingComPrice,
  scrapeGenericPage,
} from '../../_shared/market';

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { response } = await verifyFirebaseRequest(context.request);
  if (response) return response;

  let body: { symbol?: string; source?: string; url?: string; selector?: string; regex?: string };
  try {
    body = await readJsonBody(context.request, 256 * 1024);
  } catch (e) {
    return errorResponse((e as Error).message || 'Invalid JSON body.', 400);
  }

  const symbol = String(body.symbol || '').trim();
  const url = String(body.url || '').trim();
  const selector = String(body.selector || '').trim();
  const regex = String(body.regex || '').trim();
  const source = normalizeHoldingSource(body.source, url);

  if (!symbol && !url) {
    return errorResponse('Provide a ticker symbol or source URL to fetch a live quote.', 400);
  }

  const fxCache = new Map<string, number>();

  try {
    if (source === 'DSE') {
      const { board, errors } = await fetchDseBoard();
      const hit = lookupDseBoardHit(symbol, board);
      if (hit) {
        return jsonResponse({
          priceTzs: hit.price,
          resolvedSymbol: symbol.toUpperCase(),
          nativePrice: hit.price,
          nativeCurrency: 'TZS',
          fxRate: 1,
          sourceLabel: hit.origin,
        });
      }
      return errorResponse(errors.join('; ') || `Ticker ${symbol} not found on DSE board.`, 404);
    }

    if (source === 'UTT AMIS') {
      const { funds, error } = await fetchUttAmisNavs();
      const hit = matchUttFund(symbol, funds);
      if (hit) {
        return jsonResponse({
          priceTzs: hit.nav,
          resolvedSymbol: symbol,
          nativePrice: hit.nav,
          nativeCurrency: 'TZS',
          fxRate: 1,
          sourceLabel: `UTT AMIS (${hit.asOf || 'NAV'})`,
        });
      }
      return errorResponse(error || `Fund ${symbol} not found on UTT AMIS.`, 404);
    }

    if (source === 'StockAnalysis') {
      const sa = await fetchStockAnalysisPriceInTzs(symbol, fxCache, url);
      if (sa.price !== null) {
        return jsonResponse({
          priceTzs: sa.price,
          resolvedSymbol: sa.resolvedSymbol || symbol.toUpperCase(),
          nativePrice: sa.nativePrice ?? sa.price,
          nativeCurrency: sa.nativeCurrency || 'USD',
          fxRate: sa.fxRate ?? 1,
          sourceLabel: `StockAnalysis (${sa.resolvedSymbol || symbol})`,
        });
      }
      return errorResponse(sa.error || 'Could not find quote on StockAnalysis.', 404);
    }

    if (source === 'Investing.com') {
      const [dse, utt] = await Promise.all([fetchDseBoard(), fetchUttAmisNavs()]);
      const inv = await resolveInvestingComPrice(symbol, url, dse.board, utt.funds, fxCache);
      if (inv.price !== null) {
        return jsonResponse({
          priceTzs: inv.price,
          resolvedSymbol: symbol.toUpperCase(),
          nativePrice: inv.price,
          nativeCurrency: 'TZS',
          fxRate: 1,
          sourceLabel: inv.sourceLabel || 'Yahoo Finance',
        });
      }
      return errorResponse(inv.error || 'Could not resolve international quote.', 404);
    }

    if (source === 'Web') {
      if (!url) return errorResponse('Enter a URL for Web quote lookup.', 400);
      const scraped = await scrapeGenericPage(url, selector, regex, symbol);
      if (scraped.numeric !== null && scraped.numeric > 0) {
        return jsonResponse({
          priceTzs: scraped.numeric,
          resolvedSymbol: symbol || 'WEB',
          nativePrice: scraped.numeric,
          nativeCurrency: 'TZS',
          fxRate: 1,
          sourceLabel: scraped.sourceLabel || 'Web scraper',
        });
      }
      return errorResponse(scraped.error || 'Could not extract numeric price from URL.', 404);
    }

    // Default: Yahoo Finance (+ StockAnalysis fallback)
    const yh = await fetchYahooPriceInTzs(symbol, fxCache, url);
    if (yh.price !== null) {
      return jsonResponse({
        priceTzs: yh.price,
        resolvedSymbol: yh.resolvedSymbol || symbol.toUpperCase(),
        nativePrice: yh.nativePrice ?? yh.price,
        nativeCurrency: yh.nativeCurrency || 'USD',
        fxRate: yh.fxRate ?? 1,
        sourceLabel: yh.sourceLabel || 'Yahoo Finance',
      });
    }
    return errorResponse(yh.error || `No quote found for ${symbol}.`, 404);
  } catch (e) {
    return errorResponse((e as Error).message || 'Quote lookup failed.', 500);
  }
}
