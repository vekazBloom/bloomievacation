import type { NextRequest } from 'next/server';
import { oauthJson, oauthPreflight, oauthServerError, readOAuthForm } from '@/lib/oauth/http';
import { handleTokenRequest } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Token endpoint: authorization_code (with PKCE) and refresh_token (rotating). */
export async function POST(request: NextRequest) {
  const form = await readOAuthForm(request);
  if (!form) {
    return oauthJson({
      status: 400,
      body: { error: 'invalid_request', error_description: 'Unreadable request body.' },
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  try {
    return oauthJson(await handleTokenRequest(createSupabaseOAuthStore(), form, request.headers.get('authorization')));
  } catch (error) {
    return oauthServerError(error);
  }
}

export const OPTIONS = oauthPreflight;
