import { NextResponse, type NextRequest } from 'next/server';
import { OAUTH_CORS_HEADERS } from './config';
import type { OAuthHttpResult } from './service';

const MAX_BODY_BYTES = 64 * 1024;

export function oauthJson(result: OAuthHttpResult) {
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { ...OAUTH_CORS_HEADERS, ...result.headers },
  });
}

export function oauthPreflight() {
  return new NextResponse(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}

export function oauthServerError(error: unknown) {
  console.error('[oauth] request failed', error instanceof Error ? error.message : error);
  return oauthJson({
    status: 500,
    body: { error: 'server_error', error_description: 'Something went wrong. Try again.' },
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Token and revocation requests are application/x-www-form-urlencoded (RFC 6749); JSON is accepted
 * too because some clients send it. Returns null for an unreadable body.
 */
export async function readOAuthForm(request: NextRequest): Promise<Record<string, string> | null> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  const contentType = request.headers.get('content-type') ?? '';
  const form: Record<string, string> = {};

  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') form[key] = value;
      }
      return form;
    } catch {
      return null;
    }
  }

  const params = new URLSearchParams(raw);
  for (const key of Array.from(new Set(params.keys()))) {
    const values = params.getAll(key);
    // Parameters must not repeat (RFC 6749 §3.2); treat a repeated one as absent.
    if (values.length === 1) form[key] = values[0];
  }
  return form;
}

export async function readJsonBody(request: NextRequest): Promise<unknown | undefined> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
