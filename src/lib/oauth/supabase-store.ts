import type { AppSupabase } from '@/lib/supabase/app-client';
import { createServiceClient } from '@/lib/supabase/server';
import type {
  ActiveGrantRecord,
  ConsumeCodeResult,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
  OAuthStore,
  OAuthTokenRecord,
  PurgeCounts,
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
      // Fetched clients are never rate limited by address, so the column from 037_oauth_hardening.sql
      // is left out: metadata document sign-in only needs 038.
      const { registration_ip_hash: _unused, ...row } = client;
      const { error } = await db.from('oauth_clients').upsert(row, { onConflict: 'client_id' });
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

    async recentRegistrations(registrationIpHash, since, limit) {
      const { data, error } = await db
        .from('oauth_clients')
        .select('created_at')
        .eq('registration_ip_hash', registrationIpHash)
        .gt('created_at', since)
        .order('created_at', { ascending: true })
        .limit(limit);
      if (error) fail('count registrations', error);
      return ((data ?? []) as Array<{ created_at: string }>).map((row) => row.created_at);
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

    async listActiveGrants(userId, now): Promise<ActiveGrantRecord[]> {
      const { data: grants, error: grantError } = await db
        .from('oauth_grants')
        .select('*')
        .eq('user_id', userId)
        .is('revoked_at', null)
        .order('created_at', { ascending: false });
      if (grantError) fail('list grants', grantError);
      const rows = (grants ?? []) as OAuthGrantRecord[];
      if (rows.length === 0) return [];

      // A grant whose tokens all expired (30 days unused) or whose code was never exchanged is not connected.
      const { data: live, error: tokenError } = await db
        .from('oauth_tokens')
        .select('grant_id')
        .in(
          'grant_id',
          rows.map((grant) => grant.id)
        )
        .is('revoked_at', null)
        .gt('expires_at', now);
      if (tokenError) fail('list grant tokens', tokenError);
      const liveGrantIds = new Set(((live ?? []) as Array<{ grant_id: string }>).map((row) => row.grant_id));
      const active = rows.filter((grant) => liveGrantIds.has(grant.id));
      if (active.length === 0) return [];

      const { data: clients, error: clientError } = await db
        .from('oauth_clients')
        .select('client_id, client_name, client_uri')
        .in('client_id', Array.from(new Set(active.map((grant) => grant.client_id))));
      if (clientError) fail('list grant clients', clientError);
      const byId = new Map(
        ((clients ?? []) as Array<Pick<OAuthClientRecord, 'client_id' | 'client_name' | 'client_uri'>>).map((client) => [
          client.client_id,
          client,
        ])
      );
      return active.map((grant) => ({
        ...grant,
        client_name: byId.get(grant.client_id)?.client_name ?? null,
        client_uri: byId.get(grant.client_id)?.client_uri ?? null,
      }));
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

    /** One transaction in Postgres: oauth_purge_expired() in 037_oauth_hardening.sql. */
    async purgeExpired(cutoffs): Promise<PurgeCounts> {
      const { data, error } = await db.rpc('oauth_purge_expired', {
        p_codes_expired_before: cutoffs.codesExpiredBefore,
        p_tokens_ended_before: cutoffs.tokensEndedBefore,
        p_unused_clients_created_before: cutoffs.unusedClientsCreatedBefore,
        p_registration_ips_before: cutoffs.registrationIpsBefore,
      });
      if (error) fail('purge expired', error);
      const counts = (data ?? {}) as Partial<Record<'codes' | 'tokens' | 'clients' | 'registration_ips', number>>;
      return {
        codes: counts.codes ?? 0,
        tokens: counts.tokens ?? 0,
        clients: counts.clients ?? 0,
        registrationIps: counts.registration_ips ?? 0,
      };
    },
  };
}
