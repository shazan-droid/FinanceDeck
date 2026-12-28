import { errorResponse } from './http';

export const FIREBASE_PROJECT_ID = 'composite-wonder-4bpf3';
export const FIRESTORE_DATABASE_ID = 'ai-studio-financedesk-61bef617-812f-43ae-b252-c5370a6cbdb0';
const JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

interface GoogleJwk extends JsonWebKey {
  kid?: string;
}

interface VerifiedAuthUser {
  uid: string;
  email: string;
  token: string;
}

let cachedJwks: { keys: Map<string, GoogleJwk>; expiresAt: number } | null = null;

function base64UrlToUint8Array(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart<T>(part: string): T {
  const bytes = base64UrlToUint8Array(part);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as T;
}

async function getGoogleJwks(): Promise<Map<string, GoogleJwk>> {
  if (cachedJwks && Date.now() < cachedJwks.expiresAt) {
    return cachedJwks.keys;
  }

  const res = await fetch(JWK_URL, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public signing keys (${res.status}).`);
  }

  const payload = (await res.json()) as { keys?: GoogleJwk[] };
  const keys = new Map<string, GoogleJwk>();
  for (const k of payload.keys || []) {
    if (k.kid && k.kty === 'RSA') {
      keys.set(k.kid, k);
    }
  }

  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlSec = maxAgeMatch ? Math.min(3600, Math.max(60, Number(maxAgeMatch[1]))) : 3600;
  cachedJwks = {
    keys,
    expiresAt: Date.now() + ttlSec * 1000,
  };
  return keys;
}

export async function verifyFirebaseRequest(
  request: Request
): Promise<{ user?: VerifiedAuthUser; response?: Response }> {
  const authHeader = request.headers.get('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim() || '';
  if (!token) {
    return { response: errorResponse('Authentication required.', 401) };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { response: errorResponse('Invalid authentication token format.', 401) };
  }

  try {
    const header = decodeJwtPart<{ alg?: string; kid?: string }>(parts[0]);
    const payload = decodeJwtPart<{
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      email?: string;
      email_verified?: boolean;
    }>(parts[1]);

    if (header.alg !== 'RS256' || !header.kid) {
      return { response: errorResponse('Unsupported token signature algorithm.', 401) };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.aud !== FIREBASE_PROJECT_ID) {
      return { response: errorResponse('Token audience mismatch.', 401) };
    }
    if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
      return { response: errorResponse('Token issuer mismatch.', 401) };
    }
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) {
      return { response: errorResponse('Session expired. Please sign in again.', 401) };
    }
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
      return { response: errorResponse('Token issued-at claim is invalid.', 401) };
    }
    if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
      return { response: errorResponse('Token subject is invalid.', 401) };
    }

    const jwks = await getGoogleJwks();
    const jwk = jwks.get(header.kid);
    if (!jwk) {
      // Force one key refresh in case Google rotated keys
      cachedJwks = null;
      const refreshed = await getGoogleJwks();
      const retryJwk = refreshed.get(header.kid);
      if (!retryJwk) {
        return { response: errorResponse('Unknown signing key for token.', 401) };
      }
      return verifyWithKey(parts, retryJwk, payload, token);
    }

    return verifyWithKey(parts, jwk, payload, token);
  } catch {
    return { response: errorResponse('Invalid or expired authentication token.', 401) };
  }
}

async function verifyWithKey(
  parts: string[],
  jwk: GoogleJwk,
  payload: { sub?: string; email?: string; email_verified?: boolean },
  rawToken: string
): Promise<{ user?: VerifiedAuthUser; response?: Response }> {
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signatureBytes = base64UrlToUint8Array(parts[2]);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    signatureBytes,
    signedBytes
  );
  if (!valid) {
    return { response: errorResponse('Token signature verification failed.', 401) };
  }
  if (payload.email_verified !== true || !payload.email) {
    return { response: errorResponse('A verified Google email address is required.', 403) };
  }

  return {
    user: {
      uid: String(payload.sub),
      email: String(payload.email).toLowerCase(),
      token: rawToken,
    },
  };
}

/**
 * Verifies Pro plan membership directly against Firestore REST API using the
 * caller's own Firebase ID token so Firestore Security Rules enforce access
 * with zero service account credentials on Cloudflare Workers.
 */
export async function verifyProMember(
  user: VerifiedAuthUser,
  featureLabel: string
): Promise<{ ok: boolean; response?: Response }> {
  try {
    const url =
      `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}` +
      `/databases/${FIRESTORE_DATABASE_ID}/documents/members/${encodeURIComponent(user.uid)}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${user.token}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        ok: false,
        response: errorResponse(
          `${featureLabel} is a FinanceDesk Pro feature ($5). Upgrade to unlock AI Imports, Khums & TRA Taxes, and Report Generation.`,
          402,
          { code: 'PRO_REQUIRED' }
        ),
      };
    }

    const doc = (await res.json()) as {
      fields?: {
        plan?: { stringValue?: string };
        expiresAt?: { stringValue?: string };
      };
    };
    const plan = doc.fields?.plan?.stringValue || 'free';
    const expiresAt = doc.fields?.expiresAt?.stringValue || '';
    const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
    const isExpired = Number.isFinite(expMs) && expMs <= Date.now();

    if (plan === 'pro' && !isExpired) {
      return { ok: true };
    }

    return {
      ok: false,
      response: errorResponse(
        `${featureLabel} is a FinanceDesk Pro feature ($5). Upgrade to unlock AI Imports, Khums & TRA Taxes, and Report Generation.`,
        402,
        { code: 'PRO_REQUIRED' }
      ),
    };
  } catch {
    return {
      ok: false,
      response: errorResponse('Could not verify membership status. Please try again.', 503),
    };
  }
}
