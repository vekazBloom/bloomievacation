import { createServiceClient } from '@/lib/supabase/server';
import { authenticateOAuthAccessToken } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';
import { extractBearerValue, OAUTH_ACCESS_TOKEN_PREFIX } from '@/lib/oauth/tokens';
import { hashApiToken, isApiTokenActive, parseBearerToken, shouldTouchLastUsed } from './tokens';

export type ApiTokenAuth =
  | { ok: true; userId: string; tokenId: string }
  | { ok: false; reason: 'missing' | 'invalid' };

export async function authenticateApiToken(authorizationHeader: string | null): Promise<ApiTokenAuth> {
  const token = parseBearerToken(authorizationHeader);
  if (!token) return { ok: false, reason: authorizationHeader ? 'invalid' : 'missing' };

  const service = createServiceClient();
  const { data, error } = await service
    .from('api_tokens')
    .select('id, user_id, expires_at, revoked_at, last_used_at')
    .eq('token_hash', hashApiToken(token))
    .maybeSingle();

  if (error) {
    console.error('[mcp] token lookup failed', error.message);
    return { ok: false, reason: 'invalid' };
  }
  if (!data || !isApiTokenActive(data)) return { ok: false, reason: 'invalid' };

  if (shouldTouchLastUsed(data.last_used_at)) {
    const { error: touchError } = await service
      .from('api_tokens')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', data.id);
    if (touchError) console.error('[mcp] could not update last_used_at', touchError.message);
  }

  return { ok: true, userId: data.user_id, tokenId: data.id };
}

export type McpAuth =
  | { ok: true; userId: string; via: 'api_token' | 'oauth' }
  | { ok: false; reason: 'missing' | 'invalid'; via: 'api_token' | 'oauth' | null };

/**
 * Accepts both kinds of bearer token on /api/mcp:
 * - `bvo_…` OAuth access tokens (custom connectors in claude.ai / Claude Desktop), which must have
 *   been issued for `expectedResource`;
 * - `bv_…` personal tokens, handled exactly as before by authenticateApiToken.
 * Either way the result is the token owner's user id, so tool permissions are resolved identically.
 */
export async function authenticateMcpRequest(
  authorizationHeader: string | null,
  expectedResource: string
): Promise<McpAuth> {
  const bearer = extractBearerValue(authorizationHeader);
  if (bearer?.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
    try {
      const result = await authenticateOAuthAccessToken(createSupabaseOAuthStore(), bearer, expectedResource);
      return result.ok
        ? { ok: true, userId: result.userId, via: 'oauth' }
        : { ok: false, reason: 'invalid', via: 'oauth' };
    } catch (error) {
      console.error('[mcp] oauth token lookup failed', error instanceof Error ? error.message : error);
      return { ok: false, reason: 'invalid', via: 'oauth' };
    }
  }

  const result = await authenticateApiToken(authorizationHeader);
  return result.ok
    ? { ok: true, userId: result.userId, via: 'api_token' }
    : { ok: false, reason: result.reason, via: authorizationHeader ? 'api_token' : null };
}
