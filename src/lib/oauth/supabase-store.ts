import type { AppSupabase } from '@/lib/supabase/app-client';
import { createServiceClient } from '@/lib/supabase/server';
import type {
  ConsumeCodeResult,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
  OAuthStore,
  OAuthTokenRecord,
} from './store';

function fail(action: string, error: { message: string } | null): never {
  throw new Error(`[oauth] ${action} failed: ${error?.message ?? 'unknown error'}`);
}

/** Rows written before 038 have no metadata-document columns: those are registered clients. */
function toClientRecord(row: Partial<OAuthClientRecord> & Record<string, unknown>): OAuthClientRecord {
  return {
    ...(row as OAuthClientRecord),
    registration_type: row.registration_type ?? 'dynamic',
    metadata_fetched_at: row.metadata_fetched_at ?? null,
    metadata_expires_at: row.metadata_expires_at ?? null,
  };
}

/** Service-role access to the oauth_* tables (RLS on, no policies: nobody else can read them). */
export function createSupabaseOAuthStore(db: AppSupabase = createServiceClient()): OAuthStore {
  return {
    async insertClient(client) {
      // Registered clients leave the metadata-document columns to their defaults, so registration
      // keeps working on a database where 038_oauth_client_metadata_documents.sql has not run yet.
      const { registration_type, metadata_fetched_at, metadata_expires_at, ...row } = client;
      const { error } =
        registration_type === 'dynamic'
          ? await db.from('oauth_clients').insert(row)
          : await db.from('oauth_clients').insert(client);
      if (error) fail('insert client', error);
    },

    async getClient(clientId) {
      const { data, error } = await db.from('oauth_clients').select('*').eq('client_id', clientId).maybeSingle();
      if (error) fail('read client', error);
      return data ? toClientRecord(data as Partial<OAuthClientRecord> & Record<string, unknown>) : null;
    },

    async upsertMetadataDocumentClient(client) {
      const { error } = await db.from('oauth_clients').upsert(client, { onConflict: 'client_id' });
      if (error) fail('store metadata document client', error);
    },

    async revokeClientGrants(clientId, now) {
      const { error: grantError } = await db
        .from('oauth_grants')
        .update({ revoked_at: now })
        .eq('client_id', clientId)
        .is('revoked_at', null);
      if (grantError) fail('revoke client grants', grantError);
      const { error: tokenError } = await db
        .from('oauth_tokens')
        .update({ revoked_at: now })
        .eq('client_id', clientId)
        .is('revoked_at', null);
      if (tokenError) fail('revoke client tokens', tokenError);
    },

    async insertGrant(grant) {
      const { error } = await db.from('oauth_grants').insert(grant);
      if (error) fail('insert grant', error);
    },

    async getGrant(grantId) {
      const { data, error } = await db.from('oauth_grants').select('*').eq('id', grantId).maybeSingle();
      if (error) fail('read grant', error);
      return (data as OAuthGrantRecord | null) ?? null;
    },

    async touchGrant(grantId, now) {
      const { error } = await db.from('oauth_grants').update({ last_used_at: now }).eq('id', grantId);
      if (error) console.error('[oauth] could not update grant last_used_at', error.message);
    },

    async revokeGrant(grantId, now) {
      const { error: grantError } = await db
        .from('oauth_grants')
        .update({ revoked_at: now })
        .eq('id', grantId)
        .is('revoked_at', null);
      if (grantError) fail('revoke grant', grantError);
      const { error: tokenError } = await db
        .from('oauth_tokens')
        .update({ revoked_at: now })
        .eq('grant_id', grantId)
        .is('revoked_at', null);
      if (tokenError) fail('revoke grant tokens', tokenError);
    },

    async insertCode(code) {
      const { error } = await db.from('oauth_authorization_codes').insert(code);
      if (error) fail('insert code', error);
    },

    async consumeCode(codeHash, now): Promise<ConsumeCodeResult> {
      const { data, error } = await db
        .from('oauth_authorization_codes')
        .update({ used_at: now })
        .eq('code_hash', codeHash)
        .is('used_at', null)
        .select('*')
        .maybeSingle();
      if (error) fail('consume code', error);
      if (data) return { status: 'ok', code: data as OAuthCodeRecord };

      const { data: existing, error: readError } = await db
        .from('oauth_authorization_codes')
        .select('*')
        .eq('code_hash', codeHash)
        .maybeSingle();
      if (readError) fail('read code', readError);
      return existing ? { status: 'reused', code: existing as OAuthCodeRecord } : { status: 'missing' };
    },

    async insertTokens(tokens) {
      const { error } = await db.from('oauth_tokens').insert(tokens);
      if (error) fail('insert tokens', error);
    },

    async findToken(tokenHash) {
      const { data, error } = await db.from('oauth_tokens').select('*').eq('token_hash', tokenHash).maybeSingle();
      if (error) fail('read token', error);
      return (data as OAuthTokenRecord | null) ?? null;
    },

    async rotateRefreshToken(tokenId, replacedBy, now) {
      const { data, error } = await db
        .from('oauth_tokens')
        .update({ revoked_at: now, replaced_by: replacedBy })
        .eq('id', tokenId)
        .eq('kind', 'refresh')
        .is('revoked_at', null)
        .select('id');
      if (error) fail('rotate refresh token', error);
      return (data?.length ?? 0) === 1;
    },

    async revokeToken(tokenId, now) {
      const { error } = await db.from('oauth_tokens').update({ revoked_at: now }).eq('id', tokenId).is('revoked_at', null);
      if (error) fail('revoke token', error);
    },
  };
}
