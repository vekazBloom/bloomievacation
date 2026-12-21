/**
 * An in-memory OAuthStore that behaves like the Supabase one (atomic code use and token rotation,
 * the same filters for listing and purging), for tests of src/lib/oauth/service.ts and cimd.ts.
 */
import type {
  ActiveGrantRecord,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
  OAuthStore,
  OAuthTokenRecord,
  PurgeCutoffs,
} from '../../src/lib/oauth/store';

const ms = (value: string) => new Date(value).getTime();

export class MemoryStore implements OAuthStore {
  clients = new Map<string, OAuthClientRecord>();
  grants = new Map<string, OAuthGrantRecord>();
  codes = new Map<string, OAuthCodeRecord>();
  tokens = new Map<string, OAuthTokenRecord>();

  async insertClient(client: OAuthClientRecord) {
    this.clients.set(client.client_id, { ...client });
  }
  async getClient(id: string) {
    const client = this.clients.get(id);
    return client ? { ...client } : null;
  }
  async upsertMetadataDocumentClient(client: OAuthClientRecord) {
    this.clients.set(client.client_id, { ...client });
  }
  async revokeClientGrants(clientId: string, now: string) {
    for (const grant of this.grants.values()) if (grant.client_id === clientId) await this.revokeGrant(grant.id, now);
  }
  async recentRegistrations(registrationIpHash: string, since: string, limit: number) {
    return [...this.clients.values()]
      .filter((client) => client.registration_ip_hash === registrationIpHash && ms(client.created_at) > ms(since))
      .map((client) => client.created_at)
      .sort((a, b) => ms(a) - ms(b))
      .slice(0, limit);
  }
  async insertGrant(grant: OAuthGrantRecord) {
    this.grants.set(grant.id, { ...grant });
  }
  async getGrant(id: string) {
    return this.grants.get(id) ?? null;
  }
  async touchGrant(id: string, now: string) {
    const grant = this.grants.get(id);
    if (grant) grant.last_used_at = now;
  }
  async revokeGrant(id: string, now: string) {
    const grant = this.grants.get(id);
    if (grant && !grant.revoked_at) grant.revoked_at = now;
    for (const token of this.tokens.values()) {
      if (token.grant_id === id && !token.revoked_at) token.revoked_at = now;
    }
  }
  async listActiveGrants(userId: string, now: string): Promise<ActiveGrantRecord[]> {
    const live = new Set(
      [...this.tokens.values()]
        .filter((token) => !token.revoked_at && ms(token.expires_at) > ms(now))
        .map((token) => token.grant_id)
    );
    return [...this.grants.values()]
      .filter((grant) => grant.user_id === userId && !grant.revoked_at && live.has(grant.id))
      .sort((a, b) => ms(b.created_at) - ms(a.created_at))
      .map((grant) => {
        const client = this.clients.get(grant.client_id);
        return { ...grant, client_name: client?.client_name ?? null, client_uri: client?.client_uri ?? null };
      });
  }
  async insertCode(code: OAuthCodeRecord) {
    this.codes.set(code.code_hash, { ...code });
  }
  async consumeCode(hash: string, now: string) {
    const code = this.codes.get(hash);
    if (!code) return { status: 'missing' as const };
    if (code.used_at) return { status: 'reused' as const, code: { ...code } };
    code.used_at = now;
    return { status: 'ok' as const, code: { ...code } };
  }
  async insertTokens(tokens: OAuthTokenRecord[]) {
    for (const token of tokens) this.tokens.set(token.id, { ...token });
  }
  async findToken(hash: string) {
    for (const token of this.tokens.values()) if (token.token_hash === hash) return { ...token };
    return null;
  }
  async rotateRefreshToken(id: string, replacedBy: string, now: string) {
    const token = this.tokens.get(id);
    if (!token || token.kind !== 'refresh' || token.revoked_at) return false;
    token.revoked_at = now;
    token.replaced_by = replacedBy;
    return true;
  }
  async revokeToken(id: string, now: string) {
    const token = this.tokens.get(id);
    if (token && !token.revoked_at) token.revoked_at = now;
  }
  /** Same conditions as oauth_purge_expired() in supabase/migrations/037_oauth_hardening.sql. */
  async purgeExpired(cutoffs: PurgeCutoffs) {
    const counts = { codes: 0, tokens: 0, clients: 0, registrationIps: 0 };
    for (const [hash, code] of this.codes) {
      if (ms(code.expires_at) < ms(cutoffs.codesExpiredBefore)) {
        this.codes.delete(hash);
        counts.codes += 1;
      }
    }
    const tokenCutoff = ms(cutoffs.tokensEndedBefore);
    for (const [id, token] of this.tokens) {
      const expired = ms(token.expires_at) < tokenCutoff;
      const revoked = token.revoked_at !== null && ms(token.revoked_at) < tokenCutoff && token.replaced_by === null;
      if (expired || revoked) {
        this.tokens.delete(id);
        counts.tokens += 1;
      }
    }
    const granted = new Set([...this.grants.values()].map((grant) => grant.client_id));
    for (const [id, client] of this.clients) {
      if (ms(client.created_at) < ms(cutoffs.unusedClientsCreatedBefore) && !granted.has(id)) {
        this.clients.delete(id);
        counts.clients += 1;
      }
    }
    for (const client of this.clients.values()) {
      if (client.registration_ip_hash !== null && ms(client.created_at) < ms(cutoffs.registrationIpsBefore)) {
        client.registration_ip_hash = null;
        counts.registrationIps += 1;
      }
    }
    return counts;
  }
}
