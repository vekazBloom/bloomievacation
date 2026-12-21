/**
 * The whole OAuth flow (register → authorize → token → refresh → revoke → MCP auth) against an
 * in-memory OAuthStore that behaves like the Supabase one (atomic code use and token rotation).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readAuthorizeParams, validateAuthorizeRequest } from '../src/lib/oauth/authorize';
import { REFRESH_REUSE_GRACE_SECONDS } from '../src/lib/oauth/config';
import {
  authenticateOAuthAccessToken,
  createAuthorizationCode,
  handleRevocationRequest,
  handleTokenRequest,
  registerClient,
} from '../src/lib/oauth/service';
import type {
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
  OAuthStore,
  OAuthTokenRecord,
} from '../src/lib/oauth/store';
import { hashOAuthSecret, s256 } from '../src/lib/oauth/tokens';

const ORIGIN = 'https://bloomievacation.vercel.app';
const RESOURCE = `${ORIGIN}/api/mcp`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const USER = '11111111-1111-1111-1111-111111111111';
const VERIFIER = 'v'.repeat(20) + '-._~' + 'x'.repeat(30);

class MemoryStore implements OAuthStore {
  clients = new Map<string, OAuthClientRecord>();
  grants = new Map<string, OAuthGrantRecord>();
  codes = new Map<string, OAuthCodeRecord>();
  tokens = new Map<string, OAuthTokenRecord>();

  async insertClient(client: OAuthClientRecord) {
    this.clients.set(client.client_id, { ...client });
  }
  async getClient(id: string) {
    return this.clients.get(id) ?? null;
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
}

const T0 = new Date('2026-12-21T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

async function register(store: OAuthStore, overrides: Record<string, unknown> = {}) {
  const result = await registerClient(
    store,
    { client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', ...overrides },
    T0
  );
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body as { client_id: string; client_secret?: string; token_endpoint_auth_method: string; grant_types: string[] };
}

async function authorize(store: OAuthStore, clientId: string, extra: Record<string, string> = {}) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    state: 'st',
    code_challenge: s256(VERIFIER),
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...extra,
  });
  const { params, duplicate } = readAuthorizeParams(query);
  const validation = validateAuthorizeRequest(params, duplicate, await store.getClient(clientId), RESOURCE);
  assert.equal(validation.ok, true, JSON.stringify(validation));
  if (!validation.ok) throw new Error('unreachable');
  return createAuthorizationCode(store, validation.request, USER, T0);
}

function exchangeForm(clientId: string, code: string, extra: Record<string, string> = {}) {
  return {
    grant_type: 'authorization_code',
    code,
    redirect_uri: CALLBACK,
    client_id: clientId,
    code_verifier: VERIFIER,
    resource: RESOURCE,
    ...extra,
  };
}

type TokenBody = { access_token: string; refresh_token?: string; token_type: string; expires_in: number; scope: string };

async function fullLogin(store: MemoryStore) {
  const client = await register(store);
  const code = await authorize(store, client.client_id);
  const result = await handleTokenRequest(store, exchangeForm(client.client_id, code), null, at(5));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return { client, tokens: result.body as TokenBody };
}

test('register → authorize → token → access /api/mcp as the consenting user', async () => {
  const store = new MemoryStore();
  const client = await register(store);
  assert.match(client.client_id, /^bvcl_/);
  assert.equal(client.client_secret, undefined, 'public clients get no secret');

  const code = await authorize(store, client.client_id);
  assert.match(code, /^bvc_/);
  assert.ok(!store.codes.has(code), 'codes are stored hashed');

  const result = await handleTokenRequest(store, exchangeForm(client.client_id, code), null, at(5));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.headers?.['Cache-Control'], 'no-store');
  const tokens = result.body as TokenBody;
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, 'mcp');
  assert.match(tokens.access_token, /^bvo_/);
  assert.match(tokens.refresh_token ?? '', /^bvr_/);
  for (const row of store.tokens.values()) {
    assert.notEqual(row.token_hash, tokens.access_token);
    assert.notEqual(row.token_hash, tokens.refresh_token);
  }

  const auth = await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(10));
  assert.deepEqual(auth, {
    ok: true,
    userId: USER,
    grantId: [...store.grants.keys()][0],
    clientId: client.client_id,
  });
  // Trailing slash / case differences in the resource still match.
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, `${RESOURCE}/`, at(10))).ok, true);
});

test('access tokens are rejected for another resource, after expiry, and when unknown', async () => {
  const store = new MemoryStore();
  const { tokens } = await fullLogin(store);
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, 'https://preview.vercel.app/api/mcp', at(10))).ok, false);
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(3605))).ok, false);
  assert.equal((await authenticateOAuthAccessToken(store, 'bvo_' + 'A'.repeat(43), RESOURCE, at(10))).ok, false);
  assert.equal((await authenticateOAuthAccessToken(store, tokens.refresh_token!, RESOURCE, at(10))).ok, false);
  assert.equal((await authenticateOAuthAccessToken(store, 'bv_' + 'A'.repeat(43), RESOURCE, at(10))).ok, false);
});

test('a code works once; reusing it revokes what it produced', async () => {
  const store = new MemoryStore();
  const client = await register(store);
  const code = await authorize(store, client.client_id);
  const first = await handleTokenRequest(store, exchangeForm(client.client_id, code), null, at(5));
  assert.equal(first.status, 200);
  const second = await handleTokenRequest(store, exchangeForm(client.client_id, code), null, at(6));
  assert.equal(second.status, 400);
  assert.equal((second.body as { error: string }).error, 'invalid_grant');
  const access = (first.body as TokenBody).access_token;
  assert.equal((await authenticateOAuthAccessToken(store, access, RESOURCE, at(7))).ok, false);
});

test('token exchange checks PKCE, client, redirect URI, resource, scope and expiry', async () => {
  const store = new MemoryStore();
  const client = await register(store);
  const other = await register(store);

  const cases: Array<[Record<string, string>, string, Date?]> = [
    [{ code_verifier: 'w'.repeat(50) }, 'invalid_grant'],
    [{ client_id: other.client_id }, 'invalid_grant'],
    [{ redirect_uri: 'https://claude.ai/other' }, 'invalid_grant'],
    [{ resource: 'https://other.example/api/mcp' }, 'invalid_target'],
    [{ scope: 'mcp admin' }, 'invalid_scope'],
    [{}, 'invalid_grant', at(601)],
    [{ code: 'bvc_' + 'Z'.repeat(43) }, 'invalid_grant'],
  ];
  for (const [extra, error, when] of cases) {
    const code = await authorize(store, client.client_id);
    const result = await handleTokenRequest(store, exchangeForm(client.client_id, code, extra), null, when ?? at(5));
    assert.equal(result.status, 400, JSON.stringify(extra));
    assert.equal((result.body as { error: string }).error, error, JSON.stringify(extra));
  }

  const code = await authorize(store, client.client_id);
  const missingVerifier = exchangeForm(client.client_id, code) as Record<string, string>;
  delete missingVerifier.code_verifier;
  const result = await handleTokenRequest(store, missingVerifier, null, at(5));
  assert.equal((result.body as { error: string }).error, 'invalid_request');

  // redirect_uri and resource are optional at the token endpoint.
  const lenient = await authorize(store, client.client_id);
  const form = exchangeForm(client.client_id, lenient) as Record<string, string>;
  delete form.redirect_uri;
  delete form.resource;
  assert.equal((await handleTokenRequest(store, form, null, at(5))).status, 200);
});

test('grant type and client errors', async () => {
  const store = new MemoryStore();
  assert.equal(((await handleTokenRequest(store, {}, null)).body as { error: string }).error, 'invalid_request');
  assert.equal(
    ((await handleTokenRequest(store, { grant_type: 'password' }, null)).body as { error: string }).error,
    'unsupported_grant_type'
  );
  const unknown = await handleTokenRequest(store, { grant_type: 'authorization_code', client_id: 'nope', code: 'x' }, null);
  assert.equal(unknown.status, 401);
  assert.equal((unknown.body as { error: string }).error, 'invalid_client');
});

test('refresh rotates tokens; the old refresh token stops working', async () => {
  const store = new MemoryStore();
  const { client, tokens } = await fullLogin(store);

  const refreshed = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: client.client_id, resource: RESOURCE },
    null,
    at(4000)
  );
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  const next = refreshed.body as TokenBody;
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await authenticateOAuthAccessToken(store, next.access_token, RESOURCE, at(4001))).ok, true);
  assert.ok([...store.grants.values()][0].last_used_at);

  // Retried within the grace window (e.g. lost response): refused, but the new tokens survive.
  const retry = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: client.client_id },
    null,
    at(4000 + REFRESH_REUSE_GRACE_SECONDS - 1)
  );
  assert.equal((retry.body as { error: string }).error, 'invalid_grant');
  assert.equal((await authenticateOAuthAccessToken(store, next.access_token, RESOURCE, at(4002))).ok, true);

  // Replayed later: treated as theft, the whole grant is revoked.
  const replay = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: client.client_id },
    null,
    at(5000)
  );
  assert.equal((replay.body as { error: string }).error, 'invalid_grant');
  assert.equal((await authenticateOAuthAccessToken(store, next.access_token, RESOURCE, at(5001))).ok, false);
  const afterTheft = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: next.refresh_token!, client_id: client.client_id },
    null,
    at(5002)
  );
  assert.equal(afterTheft.status, 400);
});

test('refresh is refused for another client, after expiry, or for a different resource', async () => {
  const store = new MemoryStore();
  const { client, tokens } = await fullLogin(store);
  const other = await register(store);
  const form = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: other.client_id };
  assert.equal(((await handleTokenRequest(store, form, null, at(10))).body as { error: string }).error, 'invalid_grant');

  const wrongResource = await handleTokenRequest(
    store,
    { ...form, client_id: client.client_id, resource: 'https://x.example/api/mcp' },
    null,
    at(10)
  );
  assert.equal((wrongResource.body as { error: string }).error, 'invalid_target');

  const expired = await handleTokenRequest(store, { ...form, client_id: client.client_id }, null, at(31 * 24 * 3600));
  assert.equal((expired.body as { error: string }).error, 'invalid_grant');
});

test('clients that did not register refresh_token get no refresh token', async () => {
  const store = new MemoryStore();
  const client = await register(store, { grant_types: ['authorization_code'] });
  const code = await authorize(store, client.client_id);
  const result = await handleTokenRequest(store, exchangeForm(client.client_id, code), null, at(5));
  assert.equal(result.status, 200);
  assert.equal((result.body as TokenBody).refresh_token, undefined);
});

test('confidential clients must authenticate (client_secret_basic and client_secret_post)', async () => {
  const store = new MemoryStore();
  const client = await register(store, { token_endpoint_auth_method: 'client_secret_basic' });
  assert.match(client.client_secret ?? '', /^bvcs_/);
  assert.equal(store.clients.get(client.client_id)?.client_secret_hash, hashOAuthSecret(client.client_secret!));

  const basic = (secret: string) => `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString('base64')}`;
  const form = (code: string) => {
    const f = exchangeForm(client.client_id, code) as Record<string, string>;
    delete f.client_id;
    return f;
  };

  const noSecret = await handleTokenRequest(store, exchangeForm(client.client_id, await authorize(store, client.client_id)), null, at(5));
  assert.equal(noSecret.status, 401);

  const wrong = await handleTokenRequest(store, form(await authorize(store, client.client_id)), basic('bvcs_wrong'), at(5));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers?.['WWW-Authenticate'], 'Basic realm="bloomievacation"');

  const ok = await handleTokenRequest(store, form(await authorize(store, client.client_id)), basic(client.client_secret!), at(5));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  const post = await handleTokenRequest(
    store,
    exchangeForm(client.client_id, await authorize(store, client.client_id), { client_secret: client.client_secret! }),
    null,
    at(5)
  );
  assert.equal(post.status, 200, JSON.stringify(post.body));
});

test('revocation: refresh token disconnects the grant; unknown tokens still get 200', async () => {
  const store = new MemoryStore();
  const { client, tokens } = await fullLogin(store);

  const unknown = await handleRevocationRequest(store, { token: 'bvr_nope', client_id: client.client_id }, null, at(10));
  assert.equal(unknown.status, 200);

  const other = await register(store);
  await handleRevocationRequest(store, { token: tokens.refresh_token!, client_id: other.client_id }, null, at(10));
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(11))).ok, true, 'other clients cannot revoke');

  const revoked = await handleRevocationRequest(store, { token: tokens.refresh_token!, client_id: client.client_id }, null, at(12));
  assert.equal(revoked.status, 200);
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(13))).ok, false);
  assert.ok([...store.grants.values()][0].revoked_at);
});

test('revoking just an access token leaves the refresh token usable', async () => {
  const store = new MemoryStore();
  const { client, tokens } = await fullLogin(store);
  await handleRevocationRequest(store, { token: tokens.access_token, client_id: client.client_id }, null, at(10));
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(11))).ok, false);
  const refreshed = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: client.client_id },
    null,
    at(12)
  );
  assert.equal(refreshed.status, 200);
});

test('a code issued before the grant was revoked cannot be exchanged', async () => {
  const store = new MemoryStore();
  const client = await register(store);
  const code = await authorize(store, client.client_id);
  const grantId = [...store.grants.keys()][0];
  await store.revokeGrant(grantId, at(1).toISOString());
  const result = await handleTokenRequest(store, exchangeForm(client.client_id, code), null, at(5));
  assert.equal((result.body as { error: string }).error, 'invalid_grant');
});
