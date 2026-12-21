import type { NextRequest } from 'next/server';
import { oauthJson, oauthPreflight, oauthServerError, readOAuthForm } from '@/lib/oauth/http';
import { handleRevocationRequest } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Token revocation (RFC 7009). Revoking a refresh token disconnects the whole grant. */
export async function POST(request: NextRequest) {
  const form = await readOAuthForm(request);
  if (!form) {
    return oauthJson({ status: 400, body: { error: 'invalid_request', error_description: 'Unreadable request body.' } });
  }
  try {
    return oauthJson(
      await handleRevocationRequest(createSupabaseOAuthStore(), form, request.headers.get('authorization'))
    );
  } catch (error) {
    return oauthServerError(error);
  }
}

export const OPTIONS = oauthPreflight;
