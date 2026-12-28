import { verifyFirebaseRequest } from '../../_shared/auth';
import { errorResponse, jsonResponse, readJsonBody, type PagesContext } from '../../_shared/http';
import {
  fetchDseBoard,
  fetchUttAmisNavs,
  lookupDseBoardHit,
  matchUttFund,
  nowStamp,
  scrapeGenericPage,
  type BoardMap,
  type UttMap,
} from '../../_shared/market';

interface IndicatorInput {
  id: number;
  name?: string;
  url?: string;
  selector?: string;
  regex?: string;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { response } = await verifyFirebaseRequest(context.request);
  if (response) return response;

  let body: { indicators?: IndicatorInput[] };
  try {
    body = await readJsonBody<{ indicators?: IndicatorInput[] }>(context.request, 1024 * 1024);
  } catch (e) {
    return errorResponse((e as Error).message || 'Invalid JSON body.', 400);
  }

  const indicators = Array.isArray(body.indicators) ? body.indicators.slice(0, 100) : [];
  const needsDse = indicators.some((i) => String(i.regex || '').startsWith('DSE_'));
  const needsUtt = indicators.some((i) => String(i.regex || '').startsWith('UTT_'));

  const [dseResult, uttResult] = await Promise.all([
    needsDse ? fetchDseBoard(true) : Promise.resolve({ board: {} as BoardMap, errors: [] as string[] }),
    needsUtt
      ? fetchUttAmisNavs()
      : Promise.resolve({ funds: {} as UttMap, asOf: '', error: undefined as string | undefined }),
  ]);

  const stamp = nowStamp();
  let updatedCount = 0;
  const updates: Array<{ id: number; value: string; updated: string }> = [];

  for (const ind of indicators) {
    const regex = String(ind.regex || '');
    const name = String(ind.name || '');
    const url = String(ind.url || '');
    const selector = String(ind.selector || '');
    let val = 'n/a';

    try {
      if (regex.startsWith('UTT_')) {
        const hit = matchUttFund(regex.replace('UTT_', ''), uttResult.funds);
        if (hit) {
          val = `TZS ${hit.nav.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`;
          updatedCount += 1;
        }
      } else if (regex.startsWith('DSE_')) {
        const hit = lookupDseBoardHit(regex.replace('DSE_', '').toUpperCase(), dseResult.board);
        if (hit) {
          val = `TZS ${hit.price.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`;
          updatedCount += 1;
        }
      } else if (url) {
        const scraped = await scrapeGenericPage(url, selector, regex, name);
        if (scraped.raw) {
          val = scraped.raw;
          updatedCount += 1;
        } else if (scraped.error) {
          val = `err: ${scraped.error.slice(0, 40)}`;
        }
      }
    } catch (e) {
      val = `err: ${(e as Error).message.slice(0, 40)}`;
    }

    updates.push({ id: Number(ind.id) || 0, value: val, updated: stamp });
  }

  return jsonResponse({
    updatedCount,
    updates,
    message: `Updated ${updatedCount} indicator(s)`,
  });
}
