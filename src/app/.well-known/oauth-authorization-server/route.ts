import { NextResponse, type NextRequest } from 'next/server';
import { authorizationServerMetadata, OAUTH_CORS_HEADERS } from '@/lib/oauth/config';
import { oauthPreflight } from '@/lib/oauth/http';
import { originFromHeaders } from '@/lib/oauth/origin';

export const dynamic = 'force-dynamic';

/** RFC 8414 authorization server metadata. The issuer is the app origin, so there is no path to insert. */
export function GET(request: NextRequest) {
  return NextResponse.json(authorizationServerMetadata(originFromHeaders(request.headers, request.nextUrl.origin)), {
    headers: { ...OAUTH_CORS_HEADERS, 'Cache-Control': 'public, max-age=3600' },
  });
}

export const OPTIONS = oauthPreflight;
