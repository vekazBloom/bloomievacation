import type { NextRequest } from 'next/server';
import { oauthJson, oauthPreflight, oauthServerError, readJsonBody } from '@/lib/oauth/http';
import { registerClient } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Dynamic client registration (RFC 7591). Open, as MCP clients such as claude.ai register themselves. */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (body === undefined) {
    return oauthJson({
      status: 400,
      body: { error: 'invalid_client_metadata', error_description: 'Body must be JSON client metadata.' },
    });
  }
  try {
    return oauthJson(await registerClient(createSupabaseOAuthStore(), body));
  } catch (error) {
    return oauthServerError(error);
  }
}

export const OPTIONS = oauthPreflight;
