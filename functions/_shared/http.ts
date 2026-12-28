export interface PagesEnv {
  GEMINI_API_KEY?: string;
}

export interface PagesContext<Env = PagesEnv> {
  request: Request;
  env: Env;
  params: Record<string, string>;
  data: Record<string, unknown>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cache-Control': 'no-store',
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
    },
  });
}

export function errorResponse(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return jsonResponse({ error: message, ...(extra || {}) }, status);
}

export async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = 9 * 1024 * 1024
): Promise<T> {
  const lenHeader = request.headers.get('content-length');
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error('Request payload exceeds the maximum allowed size.');
    }
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new Error('Request payload exceeds the maximum allowed size.');
  }
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}
