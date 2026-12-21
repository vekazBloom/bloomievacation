import type { NextRequest } from 'next/server';
import { oauthJson, oauthPreflight, oauthServerError, readJsonBody } from '@/lib/oauth/http';
import { hashRegistrationRateKey, registrationRateKey } from '@/lib/oauth/rate-limit';
import { registerClient } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Dynamic client registration (RFC 7591). Open, as MCP clients such as claude.ai register themselves,
 * so it is rate limited per address (REGISTRATION_RATE_LIMIT per hour; 429 over it).
 */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (body === undefined) {
    return oauthJson({
      status: 400,
      body: { error: 'invalid_client_metadata', error_description: 'Body must be JSON client metadata.' },
    });
  }
  try {
    const registrationIpHash = hashRegistrationRateKey(registrationRateKey(request.headers));
    return oauthJson(await registerClient(createSupabaseOAuthStore(), body, new Date(), { registrationIpHash }));
  } catch (error) {
    return oauthServerError(error);
  }
}

export const OPTIONS = oauthPreflight;
