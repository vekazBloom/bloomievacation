import type { TokenEndpointAuthMethod } from './config';

/** Rows of the tables in supabase/migrations/036_oauth.sql. Timestamps are ISO strings. */
export type OAuthClientRecord = {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string | null;
  client_uri: string | null;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: TokenEndpointAuthMethod;
  software_id: string | null;
  software_version: string | null;
  /**
   * dynamic: registered through POST /api/oauth/register (RFC 7591), id `bvcl_…`.
   * metadata_document: the client_id is an https URL whose Client ID Metadata Document was fetched.
   */
  registration_type: 'dynamic' | 'metadata_document';
  /** Metadata documents only: when the document was last fetched, and until when that copy is used. */
  metadata_fetched_at: string | null;
  metadata_expires_at: string | null;
  /** Hash of the address that registered the client, for the registration rate limit. Cleared after a day. */
  registration_ip_hash: string | null;
  created_at: string;
};

/** One user's consent to one client; groups the codes and tokens it produced, so it can be revoked as a whole. */
export type OAuthGrantRecord = {
  id: string;
  client_id: string;
  user_id: string;
  scope: string;
  resource: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

export type OAuthCodeRecord = {
  code_hash: string;
  grant_id: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
};

export type OAuthTokenRecord = {
  id: string;
  token_hash: string;
  kind: 'access' | 'refresh';
  grant_id: string;
  client_id: string;
  user_id: string;
  scope: string;
  resource: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  /** Set when a refresh token was rotated (as opposed to revoked): the id of its successor. */
  replaced_by: string | null;
};

/** A grant listed on the profile page, with the name its client registered. */
export type ActiveGrantRecord = OAuthGrantRecord & {
  client_name: string | null;
  client_uri: string | null;
};

/** What the cleanup deletes: everything strictly before each cutoff (ISO timestamps). */
export type PurgeCutoffs = {
  /** Authorization codes whose expires_at is before this. */
  codesExpiredBefore: string;
  /**
   * Tokens whose expires_at is before this, and tokens revoked before this, except rotated refresh
   * tokens (replaced_by set), which are kept until they expire for refresh token reuse detection.
   */
  tokensEndedBefore: string;
  /** Clients created before this that never got a grant. */
  unusedClientsCreatedBefore: string;
  /** registration_ip_hash is cleared on clients created before this. */
  registrationIpsBefore: string;
};

export type PurgeCounts = { codes: number; tokens: number; clients: number; registrationIps: number };

export type ConsumeCodeResult =
  | { status: 'ok'; code: OAuthCodeRecord }
  | { status: 'reused'; code: OAuthCodeRecord }
  | { status: 'missing' };

/** Persistence used by the OAuth service. Supabase in the app, in-memory in tests. */
export interface OAuthStore {
  insertClient(client: OAuthClientRecord): Promise<void>;
  getClient(clientId: string): Promise<OAuthClientRecord | null>;
  /** Inserts or replaces a client fetched from its Client ID Metadata Document (keyed by client_id). */
  upsertMetadataDocumentClient(client: OAuthClientRecord): Promise<void>;
  /** Revokes every grant of the client, and with them all their tokens. */
  revokeClientGrants(clientId: string, now: string): Promise<void>;
  /** created_at of clients registered from this address hash after `since`, oldest first, at most `limit`. */
  recentRegistrations(registrationIpHash: string, since: string, limit: number): Promise<string[]>;

  insertGrant(grant: OAuthGrantRecord): Promise<void>;
  getGrant(grantId: string): Promise<OAuthGrantRecord | null>;
  touchGrant(grantId: string, now: string): Promise<void>;
  /** Marks the grant and every token issued under it as revoked. */
  revokeGrant(grantId: string, now: string): Promise<void>;
  /** The user's grants that are not revoked and still hold an unrevoked, unexpired token; newest first. */
  listActiveGrants(userId: string, now: string): Promise<ActiveGrantRecord[]>;

  insertCode(code: OAuthCodeRecord): Promise<void>;
  /** Atomically marks an unused code as used. Reports a code that was already used. */
  consumeCode(codeHash: string, now: string): Promise<ConsumeCodeResult>;

  insertTokens(tokens: OAuthTokenRecord[]): Promise<void>;
  findToken(tokenHash: string): Promise<OAuthTokenRecord | null>;
  /** Atomically revokes a still-active refresh token and records its successor. False if it was no longer active. */
  rotateRefreshToken(tokenId: string, replacedBy: string, now: string): Promise<boolean>;
  revokeToken(tokenId: string, now: string): Promise<void>;

  /** Deletes expired codes, ended tokens and unused clients, and clears old registration addresses. */
  purgeExpired(cutoffs: PurgeCutoffs): Promise<PurgeCounts>;
}
