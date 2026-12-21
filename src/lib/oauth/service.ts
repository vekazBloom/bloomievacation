/**
 * The OAuth 2.1 authorization server behind /api/oauth/* and /oauth/authorize, written against
 * an `OAuthStore` so the whole flow can be tested without a database.
 */
import { randomUUID } from 'node:crypto';
import { resolveClient, type ClientResolveOptions } from './cimd';
import { parseClientRegistration } from './clients';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_SECONDS,
  canonicalResourceUri,
  OAUTH_RETENTION,
  OAUTH_SCOPE,
  REFRESH_REUSE_GRACE_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  REGISTRATION_RATE_LIMIT,
  REGISTRATION_RATE_WINDOW_SECONDS,
  resourceMatches,
} from './config';
import type { ValidatedAuthorizeRequest } from './authorize';
import type { OAuthClientRecord, OAuthStore, OAuthTokenRecord, PurgeCounts, PurgeCutoffs } from './store';
import {
  generateClientId,
  generateOAuthSecret,
  hashOAuthSecret,
  looksLikeOAuthAccessToken,
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_CLIENT_SECRET_PREFIX,
  OAUTH_CODE_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
  safeEqual,
  verifyPkceS256,
} from './tokens';

export type OAuthHttpResult = { status: number; body: unknown; headers?: Record<string, string> };

/** Token responses must never be cached (RFC 6749 §5.1). */
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

function iso(date: Date) {
  return date.toISOString();
}

function addSeconds(date: Date, seconds: number) {
  return new Date(date.getTime() + seconds * 1000);
}

function oauthError(status: number, error: string, description: string, headers?: Record<string, string>): OAuthHttpResult {
  return { status, body: { error, error_description: description }, headers: { ...NO_STORE, ...headers } };
}

// ---------------------------------------------------------------------------------------------
// Dynamic client registration (RFC 7591)
// ---------------------------------------------------------------------------------------------

/**
 * 429 once `registrationIpHash` has registered REGISTRATION_RATE_LIMIT clients within the window.
 * Counted over oauth_clients itself, so only registrations that created a row count. Two requests
 * racing past the count can overshoot the limit by the number in flight, which is fine for a limit
 * that exists to stop someone filling the table.
 */
async function registrationRateLimited(store: OAuthStore, registrationIpHash: string, now: Date) {
  const windowMs = REGISTRATION_RATE_WINDOW_SECONDS * 1000;
  const recent = await store.recentRegistrations(
    registrationIpHash,
    iso(new Date(now.getTime() - windowMs)),
    REGISTRATION_RATE_LIMIT
  );
  if (recent.length < REGISTRATION_RATE_LIMIT) return null;

  const retryAfter = Math.max(1, Math.ceil((new Date(recent[0]).getTime() + windowMs - now.getTime()) / 1000));
  return oauthError(
    429,
    'temporarily_unavailable',
    `Too many client registrations from this address. Try again in ${Math.ceil(retryAfter / 60)} min.`,
    { 'Retry-After': String(retryAfter) }
  );
}

export async function registerClient(
  store: OAuthStore,
  body: unknown,
  now = new Date(),
  options: { registrationIpHash?: string | null } = {}
): Promise<OAuthHttpResult> {
  const parsed = parseClientRegistration(body);
  if (!parsed.ok) return oauthError(400, parsed.error, parsed.error_description);

  // Invalid metadata is refused first: it costs no database work and inserts nothing.
  const registrationIpHash = options.registrationIpHash ?? null;
  if (registrationIpHash) {
    const limited = await registrationRateLimited(store, registrationIpHash, now);
    if (limited) return limited;
  }

  const { metadata } = parsed;
  const clientId = generateClientId();
  const secret = metadata.token_endpoint_auth_method === 'none' ? null : generateOAuthSecret(OAUTH_CLIENT_SECRET_PREFIX);

  const record: OAuthClientRecord = {
    client_id: clientId,
    client_secret_hash: secret?.hash ?? null,
    ...metadata,
    registration_type: 'dynamic',
    metadata_fetched_at: null,
    metadata_expires_at: null,
    registration_ip_hash: registrationIpHash,
    created_at: iso(now),
  };
  await store.insertClient(record);

  return {
    status: 201,
    headers: NO_STORE,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      ...(secret ? { client_secret: secret.value, client_secret_expires_at: 0 } : {}),
      client_name: metadata.client_name ?? undefined,
      client_uri: metadata.client_uri ?? undefined,
      redirect_uris: metadata.redirect_uris,
      grant_types: metadata.grant_types,
      response_types: ['code'],
      token_endpoint_auth_method: metadata.token_endpoint_auth_method,
      scope: OAUTH_SCOPE,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Authorization (after the user clicked "Allow")
// ---------------------------------------------------------------------------------------------

/** Records the user's consent as a grant and returns a one-time authorization code for it. */
export async function createAuthorizationCode(
  store: OAuthStore,
  request: ValidatedAuthorizeRequest,
  userId: string,
  now = new Date()
) {
  const grantId = randomUUID();
  await store.insertGrant({
    id: grantId,
    client_id: request.client.client_id,
    user_id: userId,
    scope: request.scope,
    resource: request.resource,
    created_at: iso(now),
    last_used_at: null,
    revoked_at: null,
  });

  const code = generateOAuthSecret(OAUTH_CODE_PREFIX);
  await store.insertCode({
    code_hash: code.hash,
    grant_id: grantId,
    client_id: request.client.client_id,
    user_id: userId,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    scope: request.scope,
    resource: request.resource,
    created_at: iso(now),
    expires_at: iso(addSeconds(now, AUTHORIZATION_CODE_TTL_SECONDS)),
    used_at: null,
  });
  return code.value;
}

// ---------------------------------------------------------------------------------------------
// Client authentication at the token and revocation endpoints
// ---------------------------------------------------------------------------------------------

type ClientAuth = { ok: true; client: OAuthClientRecord } | { ok: false; result: OAuthHttpResult };

function decodeBasicPart(value: string) {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/** `Authorization: Basic base64(urlencode(id):urlencode(secret))` (RFC 6749 §2.3.1). */
export function parseBasicClientCredentials(header: string | null | undefined) {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header.trim());
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  const clientId = decodeBasicPart(decoded.slice(0, colon));
  const clientSecret = decodeBasicPart(decoded.slice(colon + 1));
  if (!clientId || clientSecret === null) return null;
  return { clientId, clientSecret };
}

/**
 * Who is calling the token or revocation endpoint. A client_id URL (Client ID Metadata Document) is
 * only accepted here once it has been through the authorization endpoint, which stored it; its
 * document is fetched again when the stored copy has expired.
 */
export async function authenticateClient(
  store: OAuthStore,
  form: Record<string, string>,
  authorizationHeader: string | null,
  clientOptions: ClientResolveOptions = {}
): Promise<ClientAuth> {
  const basic = parseBasicClientCredentials(authorizationHeader);
  const invalid = (description: string): ClientAuth => ({
    ok: false,
    result: oauthError(
      401,
      'invalid_client',
      description,
      basic ? { 'WWW-Authenticate': 'Basic realm="bloomievacation"' } : undefined
    ),
  });

  if (basic && form.client_id && form.client_id !== basic.clientId) {
    return invalid('client_id in the body does not match the Authorization header.');
  }
  const clientId = basic?.clientId ?? form.client_id;
  if (!clientId) return invalid('Client authentication failed: no client_id.');

  const resolved = await resolveClient(store, clientId, { ...clientOptions, knownOnly: true });
  if (!resolved.ok) {
    if (resolved.reason === 'unavailable') {
      // Draft CIMD §6.1: a transient failure to fetch the document may be reported as 503.
      return { ok: false, result: oauthError(503, 'temporarily_unavailable', resolved.description) };
    }
    return invalid(resolved.reason === 'unknown' ? 'Unknown client.' : resolved.description);
  }
  const { client } = resolved;

  if (client.registration_type === 'metadata_document') {
    // Public client by definition: presenting a secret is an error (draft CIMD §5).
    if (basic?.clientSecret || form.client_secret) {
      return invalid('This client is public (token_endpoint_auth_method "none") and must not send a client secret.');
    }
  } else if (client.client_secret_hash) {
    const secret = basic?.clientSecret ?? form.client_secret;
    if (!secret || !safeEqual(hashOAuthSecret(secret), client.client_secret_hash)) {
      return invalid('Client authentication failed.');
    }
  }
  return { ok: true, client };
}

// ---------------------------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------------------------

async function issueTokens(
  store: OAuthStore,
  base: { grantId: string; clientId: string; userId: string; scope: string; resource: string },
  withRefresh: boolean,
  now: Date,
  ids = { access: randomUUID(), refresh: randomUUID() }
) {
  const access = generateOAuthSecret(OAUTH_ACCESS_TOKEN_PREFIX);
  const refresh = withRefresh ? generateOAuthSecret(OAUTH_REFRESH_TOKEN_PREFIX) : null;
  const common = {
    grant_id: base.grantId,
    client_id: base.clientId,
    user_id: base.userId,
    scope: base.scope,
    resource: base.resource,
    created_at: iso(now),
    revoked_at: null,
    replaced_by: null,
  };
  const rows: OAuthTokenRecord[] = [
    {
      ...common,
      id: ids.access,
      token_hash: access.hash,
      kind: 'access',
      expires_at: iso(addSeconds(now, ACCESS_TOKEN_TTL_SECONDS)),
    },
  ];
  if (refresh) {
    rows.push({
      ...common,
      id: ids.refresh,
      token_hash: refresh.hash,
      kind: 'refresh',
      expires_at: iso(addSeconds(now, REFRESH_TOKEN_TTL_SECONDS)),
    });
  }
  await store.insertTokens(rows);

  return {
    status: 200,
    headers: NO_STORE,
    body: {
      access_token: access.value,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      ...(refresh ? { refresh_token: refresh.value } : {}),
      scope: base.scope,
    },
  } satisfies OAuthHttpResult;
}

function scopeProblem(requested: string | undefined, granted: string) {
  if (!requested) return null;
  const grantedSet = new Set(granted.split(' '));
  const extra = requested.split(/\s+/).filter((s) => s && !grantedSet.has(s));
  return extra.length > 0 ? `Scope not granted: ${extra.join(' ')}.` : null;
}

async function exchangeAuthorizationCode(
  store: OAuthStore,
  client: OAuthClientRecord,
  form: Record<string, string>,
  now: Date
): Promise<OAuthHttpResult> {
  if (!client.grant_types.includes('authorization_code')) {
    return oauthError(400, 'unauthorized_client', 'This client may not use the authorization code grant.');
  }
  if (!form.code) return oauthError(400, 'invalid_request', 'code is required.');
  if (!form.code_verifier) return oauthError(400, 'invalid_request', 'code_verifier is required (PKCE).');

  const consumed = await store.consumeCode(hashOAuthSecret(form.code), iso(now));
  if (consumed.status === 'missing') return oauthError(400, 'invalid_grant', 'Invalid authorization code.');
  if (consumed.status === 'reused') {
    // A code used twice may have been stolen: revoke everything it produced (OAuth 2.1 §4.1.3).
    await store.revokeGrant(consumed.code.grant_id, iso(now));
    return oauthError(400, 'invalid_grant', 'Authorization code was already used.');
  }

  const code = consumed.code;
  if (code.client_id !== client.client_id) {
    return oauthError(400, 'invalid_grant', 'Authorization code was issued to another client.');
  }
  if (new Date(code.expires_at).getTime() <= now.getTime()) {
    return oauthError(400, 'invalid_grant', 'Authorization code has expired.');
  }
  if (form.redirect_uri && form.redirect_uri !== code.redirect_uri) {
    return oauthError(400, 'invalid_grant', 'redirect_uri does not match the authorization request.');
  }
  if (!verifyPkceS256(form.code_verifier, code.code_challenge)) {
    return oauthError(400, 'invalid_grant', 'PKCE verification failed.');
  }
  if (form.resource && !resourceMatches(form.resource, code.resource)) {
    return oauthError(400, 'invalid_target', `Tokens can only be issued for ${code.resource}.`);
  }
  const scopeError = scopeProblem(form.scope, code.scope);
  if (scopeError) return oauthError(400, 'invalid_scope', scopeError);

  const grant = await store.getGrant(code.grant_id);
  if (!grant || grant.revoked_at) return oauthError(400, 'invalid_grant', 'Authorization was revoked.');

  // "Last used" on the profile page: set on connect, then on every refresh (about hourly while in use).
  await store.touchGrant(grant.id, iso(now));
  return issueTokens(
    store,
    { grantId: grant.id, clientId: client.client_id, userId: code.user_id, scope: code.scope, resource: code.resource },
    client.grant_types.includes('refresh_token'),
    now
  );
}

async function refreshAccessToken(
  store: OAuthStore,
  client: OAuthClientRecord,
  form: Record<string, string>,
  now: Date
): Promise<OAuthHttpResult> {
  if (!client.grant_types.includes('refresh_token')) {
    return oauthError(400, 'unauthorized_client', 'This client may not use refresh tokens.');
  }
  if (!form.refresh_token) return oauthError(400, 'invalid_request', 'refresh_token is required.');

  const token = await store.findToken(hashOAuthSecret(form.refresh_token));
  if (!token || token.kind !== 'refresh' || token.client_id !== client.client_id) {
    return oauthError(400, 'invalid_grant', 'Invalid refresh token.');
  }
  if (token.revoked_at) {
    const rotatedRecently =
      token.replaced_by !== null &&
      now.getTime() - new Date(token.revoked_at).getTime() < REFRESH_REUSE_GRACE_SECONDS * 1000;
    // Reuse of a rotated refresh token outside the grace window means two parties hold it.
    if (!rotatedRecently) await store.revokeGrant(token.grant_id, iso(now));
    return oauthError(400, 'invalid_grant', 'Refresh token is no longer valid.');
  }
  if (new Date(token.expires_at).getTime() <= now.getTime()) {
    return oauthError(400, 'invalid_grant', 'Refresh token has expired.');
  }
  if (form.resource && !resourceMatches(form.resource, token.resource)) {
    return oauthError(400, 'invalid_target', `Tokens can only be issued for ${token.resource}.`);
  }
  const scopeError = scopeProblem(form.scope, token.scope);
  if (scopeError) return oauthError(400, 'invalid_scope', scopeError);

  const ids = { access: randomUUID(), refresh: randomUUID() };
  // Claim the old token first, so two concurrent refreshes cannot both succeed.
  const claimed = await store.rotateRefreshToken(token.id, ids.refresh, iso(now));
  if (!claimed) return oauthError(400, 'invalid_grant', 'Refresh token is no longer valid.');

  await store.touchGrant(token.grant_id, iso(now));
  return issueTokens(
    store,
    { grantId: token.grant_id, clientId: client.client_id, userId: token.user_id, scope: token.scope, resource: token.resource },
    true,
    now,
    ids
  );
}

export async function handleTokenRequest(
  store: OAuthStore,
  form: Record<string, string>,
  authorizationHeader: string | null,
  now = new Date(),
  clientOptions: ClientResolveOptions = {}
): Promise<OAuthHttpResult> {
  const grantType = form.grant_type;
  if (!grantType) return oauthError(400, 'invalid_request', 'grant_type is required.');
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
    return oauthError(400, 'unsupported_grant_type', `Unsupported grant_type: ${grantType}.`);
  }

  const auth = await authenticateClient(store, form, authorizationHeader, { now, ...clientOptions });
  if (!auth.ok) return auth.result;

  return grantType === 'authorization_code'
    ? exchangeAuthorizationCode(store, auth.client, form, now)
    : refreshAccessToken(store, auth.client, form, now);
}

// ---------------------------------------------------------------------------------------------
// Revocation (RFC 7009)
// ---------------------------------------------------------------------------------------------

export async function handleRevocationRequest(
  store: OAuthStore,
  form: Record<string, string>,
  authorizationHeader: string | null,
  now = new Date(),
  clientOptions: ClientResolveOptions = {}
): Promise<OAuthHttpResult> {
  const auth = await authenticateClient(store, form, authorizationHeader, { now, ...clientOptions });
  if (!auth.ok) return auth.result;
  if (!form.token) return oauthError(400, 'invalid_request', 'token is required.');

  const token = await store.findToken(hashOAuthSecret(form.token));
  // Unknown tokens and other clients' tokens get the same 200, so nothing can be probed (RFC 7009 §2.2).
  if (token && token.client_id === auth.client.client_id) {
    if (token.kind === 'refresh') await store.revokeGrant(token.grant_id, iso(now));
    else await store.revokeToken(token.id, iso(now));
  }
  return { status: 200, body: {}, headers: NO_STORE };
}

// ---------------------------------------------------------------------------------------------
// Resource server: access tokens presented to /api/mcp
// ---------------------------------------------------------------------------------------------

export type OAuthAccessAuth =
  | { ok: true; userId: string; grantId: string; clientId: string }
  | { ok: false };

export async function authenticateOAuthAccessToken(
  store: OAuthStore,
  token: string,
  expectedResource: string,
  now = new Date()
): Promise<OAuthAccessAuth> {
  if (!looksLikeOAuthAccessToken(token)) return { ok: false };
  const record = await store.findToken(hashOAuthSecret(token));
  if (!record || record.kind !== 'access' || record.revoked_at) return { ok: false };
  if (new Date(record.expires_at).getTime() <= now.getTime()) return { ok: false };
  // Audience check (RFC 8707): only tokens issued for this server's MCP endpoint.
  if (!resourceMatches(record.resource, canonicalResourceUri(expectedResource) ?? expectedResource)) {
    return { ok: false };
  }
  return { ok: true, userId: record.user_id, grantId: record.grant_id, clientId: record.client_id };
}

// ---------------------------------------------------------------------------------------------
// Connected apps (profile page)
// ---------------------------------------------------------------------------------------------

/** One row of "Connected apps": a grant that still holds a live token. Names come from registration. */
export type ConnectedApp = {
  id: string;
  client_name: string | null;
  client_uri: string | null;
  created_at: string;
  last_used_at: string | null;
};

export async function listConnectedApps(store: OAuthStore, userId: string, now = new Date()): Promise<ConnectedApp[]> {
  const grants = await store.listActiveGrants(userId, iso(now));
  return grants.map((grant) => ({
    id: grant.id,
    client_name: grant.client_name,
    client_uri: grant.client_uri,
    created_at: grant.created_at,
    last_used_at: grant.last_used_at,
  }));
}

/**
 * "Disconnect": revokes the grant and every token issued under it, exactly like a replayed code or
 * refresh token does. False when the grant does not exist, is someone else's, or is already revoked.
 */
export async function disconnectConnectedApp(
  store: OAuthStore,
  userId: string,
  grantId: string,
  now = new Date()
): Promise<boolean> {
  const grant = await store.getGrant(grantId);
  if (!grant || grant.user_id !== userId || grant.revoked_at) return false;
  await store.revokeGrant(grant.id, iso(now));
  return true;
}

// ---------------------------------------------------------------------------------------------
// Cleanup (cron)
// ---------------------------------------------------------------------------------------------

export function oauthPurgeCutoffs(now = new Date()): PurgeCutoffs {
  const before = (seconds: number) => iso(new Date(now.getTime() - seconds * 1000));
  return {
    codesExpiredBefore: before(OAUTH_RETENTION.expiredCodesSeconds),
    tokensEndedBefore: before(OAUTH_RETENTION.endedTokensSeconds),
    unusedClientsCreatedBefore: before(OAUTH_RETENTION.unusedClientsSeconds),
    registrationIpsBefore: before(OAUTH_RETENTION.registrationIpSeconds),
  };
}

export async function purgeExpiredOAuthData(store: OAuthStore, now = new Date()): Promise<PurgeCounts> {
  return store.purgeExpired(oauthPurgeCutoffs(now));
}
