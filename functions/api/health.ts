import { jsonResponse } from '../_shared/http';

export async function onRequestGet(): Promise<Response> {
  return jsonResponse({
    ok: true,
    runtime: 'cloudflare-pages-functions',
    service: 'financedesk-api',
  });
}
