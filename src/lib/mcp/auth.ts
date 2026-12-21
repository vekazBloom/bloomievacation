import { createServiceClient } from '@/lib/supabase/server';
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
