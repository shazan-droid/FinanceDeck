import { onRequestGet as healthGet } from './functions/api/health';
import { onRequestPost as pricesRefreshPost } from './functions/api/prices/refresh';
import { onRequestPost as indicatorsRefreshPost } from './functions/api/indicators/refresh';
import { onRequestPost as holdingQuotePost } from './functions/api/holdings/quote';
import { onRequestPost as bankStatementParsePost } from './functions/api/bank-statement/parse';
import { errorResponse, type PagesContext, type PagesEnv } from './functions/_shared/http';

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

interface WorkerEnv extends PagesEnv {
  ASSETS?: AssetsBinding;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    if (pathname.startsWith('/api/')) {
      const context: PagesContext<WorkerEnv> = {
        request,
        env,
        params: {},
        data: {},
      };

      try {
        if (pathname === '/api/health') {
          if (method === 'GET' || method === 'HEAD') {
            return await healthGet();
          }
          return errorResponse('Method not allowed.', 405);
        }

        if (pathname === '/api/prices/refresh') {
          if (method === 'POST') return await pricesRefreshPost(context);
          return errorResponse('Method not allowed.', 405);
        }

        if (pathname === '/api/indicators/refresh') {
          if (method === 'POST') return await indicatorsRefreshPost(context);
          return errorResponse('Method not allowed.', 405);
        }

        if (pathname === '/api/holdings/quote') {
          if (method === 'POST') return await holdingQuotePost(context);
          return errorResponse('Method not allowed.', 405);
        }

        if (pathname === '/api/bank-statement/parse') {
          if (method === 'POST') return await bankStatementParsePost(context);
          return errorResponse('Method not allowed.', 405);
        }

        return errorResponse(`API route not found: ${pathname}`, 404);
      } catch (err) {
        console.error('Worker API error:', err);
        return errorResponse('Internal server error.', 500);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return errorResponse('Static assets binding (ASSETS) is not configured.', 500);
  },
};
