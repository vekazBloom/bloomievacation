import { NextResponse, type NextRequest } from 'next/server';
import { OAUTH_CORS_HEADERS, protectedResourceMetadata } from '@/lib/oauth/config';
import { oauthPreflight } from '@/lib/oauth/http';
import { originFromHeaders } from '@/lib/oauth/origin';

export const dynamic = 'force-dynamic';

/** RFC 9728 protected resource metadata (root form; the path-inserted form is under api/mcp). */
export function GET(request: NextRequest) {
  return NextResponse.json(protectedResourceMetadata(originFromHeaders(request.headers, request.nextUrl.origin)), {
    headers: { ...OAUTH_CORS_HEADERS, 'Cache-Control': 'public, max-age=3600' },
  });
}

export const OPTIONS = oauthPreflight;
