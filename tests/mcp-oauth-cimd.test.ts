/**
 * Client ID Metadata Documents (MCP 2026-07-28 client registration). The document fetch is
 * injected everywhere, so these tests make no network calls; the SSRF guard of the real fetcher is
 * tested through its resolver hook, which refuses before any connection is opened.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadAuthorizeRequest } from '../src/lib/oauth/consent';
import {
  CIMD_CACHE_SECONDS,
  CIMD_MAX_BYTES,
  clientIdUrlProblem,
  isClientIdMetadataUrl,
  metadataCacheSeconds,
  parseClientMetadataDocument,
  resolveClient,
} from '../src/lib/oauth/cimd';
import {
  createMetadataFetch,
  isPublicAddress,
  MetadataFetchError,
  resolvePublicAddresses,
  type MetadataFetch,
  type MetadataHttpResponse,
} from '../src/lib/oauth/cimd-fetch';
import { redirectUriMatches } from '../src/lib/oauth/clients';
import { authorizationServerMetadata } from '../src/lib/oauth/config';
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
import { s256 } from '../src/lib/oauth/tokens';

const ORIGIN = 'https://bloomievacation.vercel.app';
const RESOURCE = `${ORIGIN}/api/mcp`;
const CLIENT_ID = 'https://claude.ai/oauth/mcp-client-metadata.json';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const USER = '11111111-1111-1111-1111-111111111111';
const VERIFIER = 'v'.repeat(20) + '-._~' + 'x'.repeat(30);
const T0 = new Date('2026-12-21T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

class MemoryStore implements OAuthStore {
  clients = new Map<string, OAuthClientRecord>();
  grants = new Map<string, OAuthGrantRecord>();
  codes = new Map<string, OAuthCodeRecord>();
  tokens = new Map<string, OAuthTokenRecord>();

  async insertClient(client: OAuthClientRecord) {
    if (this.clients.has(client.client_id)) throw new Error('duplicate client');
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
    for (const token of this.tokens.values()) if (token.grant_id === id && !token.revoked_at) token.revoked_at = now;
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

function claudeDocument(overrides: Record<string, unknown> = {}) {
  return {
    client_id: CLIENT_ID,
    client_name: 'Claude',
    client_uri: 'https://claude.ai',
    logo_uri: 'https://claude.ai/logo.png',
    redirect_uris: [CALLBACK],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...overrides,
  };
}

function json(body: unknown, headers: Record<string, string> = {}): MetadataHttpResponse {
  return { status: 200, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

/** A scripted fetch: each call takes the next answer (a response, or an error to throw). */
function scriptedFetch(...answers: Array<MetadataHttpResponse | Error>) {
  const urls: string[] = [];
  const fetch: MetadataFetch = async (url, limits) => {
    urls.push(url.toString());
    assert.equal(limits.maxBytes, CIMD_MAX_BYTES);
    const answer = answers.shift();
    if (!answer) throw new Error(`unexpected fetch of ${url}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetch, urls };
}

// --- discovery ------------------------------------------------------------------------------------

test('authorization server metadata advertises both CIMD and dynamic registration', () => {
  const metadata = authorizationServerMetadata(ORIGIN);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.equal(metadata.registration_endpoint, `${ORIGIN}/api/oauth/register`);
  assert.ok(metadata.token_endpoint_auth_methods_supported.includes('none'));
});

// --- client_id URL ----------------------------------------------------------------------------------

test('client_id URL rules', () => {
  assert.equal(isClientIdMetadataUrl(CLIENT_ID), true);
  assert.equal(isClientIdMetadataUrl('http://example.com/c'), true);
  assert.equal(isClientIdMetadataUrl('bvcl_abc'), false);
  assert.equal(isClientIdMetadataUrl(undefined), false);

  assert.equal(clientIdUrlProblem(CLIENT_ID, ORIGIN), null);
  assert.equal(clientIdUrlProblem('https://app.example.com/client?v=1'), null);
  assert.equal(clientIdUrlProblem('https://app.example.com:443/client'), null);
  const refused: Array<[string, RegExp]> = [
    ['http://app.example.com/client', /https/],
    ['https://app.example.com', /path/],
    ['https://app.example.com/', /path/],
    ['https://app.example.com/a/../client', /\./],
    ['https://app.example.com/a/./client', /\./],
    ['https://app.example.com/a/%2E%2E/client', /\./],
    ['https://app.example.com/client#x', /fragment/],
    ['https://user:pw@app.example.com/client', /credentials/],
    ['https://app.example.com:8443/client', /port/],
    ['https://app.example.com/a client', /ASCII/],
    ['https://app.example.com\\client', /ASCII/],
    [`https://app.example.com/${'a'.repeat(2100)}`, /too long/],
    [`${ORIGIN}/api/mcp`, /this server/],
  ];
  for (const [url, pattern] of refused) assert.match(clientIdUrlProblem(url, ORIGIN) ?? '', pattern, url);
});

// --- document -----------------------------------------------------------------------------------------

test('a claude.ai-style document becomes a public client', () => {
  const parsed = parseClientMetadataDocument(claudeDocument(), CLIENT_ID);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.metadata, {
    client_name: 'Claude',
    client_uri: 'https://claude.ai',
    redirect_uris: [CALLBACK],
    grant_types: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: 'none',
    software_id: null,
    software_version: null,
  });
});

test('document defaults: no auth method means none; grant_types default to authorization_code', () => {
  const { token_endpoint_auth_method: _m, grant_types: _g, response_types: _r, ...minimal } = claudeDocument();
  const parsed = parseClientMetadataDocument(minimal, CLIENT_ID);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.metadata.token_endpoint_auth_method, 'none');
    assert.deepEqual(parsed.metadata.grant_types, ['authorization_code']);
  }
  const plural = parseClientMetadataDocument(
    claudeDocument({ token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'], jwks_uri: 'https://claude.ai/jwks' }),
    CLIENT_ID
  );
  assert.equal(plural.ok, true);
  // Unsupported grant types are dropped, not refused.
  const extra = parseClientMetadataDocument(claudeDocument({ grant_types: ['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code'] }), CLIENT_ID);
  assert.equal(extra.ok, true);
  if (extra.ok) assert.deepEqual(extra.metadata.grant_types, ['authorization_code']);
});

test('refused documents', () => {
  const cases: Array<[unknown, RegExp, boolean?]> = [
    [claudeDocument({ client_id: 'https://claude.ai/other.json' }), /does not match/, true],
    [claudeDocument({ client_id: `${CLIENT_ID}/` }), /does not match/, true],
    [[claudeDocument()], /JSON object/],
    [claudeDocument({ client_secret: 's' }), /secret/],
    [claudeDocument({ client_secret_expires_at: 0 }), /secret/],
    [claudeDocument({ redirect_uris: [] }), /redirect_uris/],
    [claudeDocument({ redirect_uris: 'https://claude.ai/cb' }), /redirect_uris/],
    [claudeDocument({ redirect_uris: ['http://claude.ai/cb'] }), /localhost/],
    [claudeDocument({ redirect_uris: ['javascript:alert(1)'] }), /forbidden/],
    [claudeDocument({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://claude.ai/cb${i}`) }), /at most/],
    [claudeDocument({ client_name: undefined }), /client_name/],
    [claudeDocument({ client_name: '   ' }), /client_name/],
    [claudeDocument({ token_endpoint_auth_method: 'client_secret_basic' }), /secret/],
    [claudeDocument({ token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ['none', 'client_secret_post'] }), /secret/],
    [claudeDocument({ token_endpoint_auth_method: 'private_key_jwt', jwks_uri: 'https://claude.ai/jwks' }), /public clients/],
    [claudeDocument({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }), /not in token_endpoint_auth_methods_supported/],
    [claudeDocument({ jwks: { keys: [] }, jwks_uri: 'https://claude.ai/jwks' }), /jwks/],
    [claudeDocument({ grant_types: ['refresh_token'] }), /authorization_code/],
    [claudeDocument({ response_types: ['token'] }), /code/],
  ];
  for (const [doc, pattern, mismatch] of cases) {
    const parsed = parseClientMetadataDocument(doc, CLIENT_ID);
    assert.equal(parsed.ok, false, JSON.stringify(doc));
    if (!parsed.ok) {
      assert.match(parsed.description, pattern, JSON.stringify(doc));
      assert.equal(parsed.mismatch === true, mismatch === true);
    }
  }
});

test('informative fields are client-asserted: long names are cut, bad URIs dropped', () => {
  const parsed = parseClientMetadataDocument(claudeDocument({ client_name: 'C'.repeat(500), client_uri: 'javascript:alert(1)' }), CLIENT_ID);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.metadata.client_name?.length, 200);
    assert.equal(parsed.metadata.client_uri, null);
  }
});

// --- cache lifetime -------------------------------------------------------------------------------------

test('cache lifetime follows Cache-Control, Age and Expires within bounds', () => {
  const { min, max } = CIMD_CACHE_SECONDS;
  assert.equal(metadataCacheSeconds({}), CIMD_CACHE_SECONDS.default);
  assert.equal(metadataCacheSeconds({ 'cache-control': 'public, max-age=3600' }), 3600);
  assert.equal(metadataCacheSeconds({ 'cache-control': 'max-age=3600', age: '600' }), 3000);
  assert.equal(metadataCacheSeconds({ 'cache-control': 'max-age=5' }), min);
  assert.equal(metadataCacheSeconds({ 'cache-control': 'max-age=31536000, immutable' }), max);
  assert.equal(metadataCacheSeconds({ 'cache-control': 'no-store' }), min);
  assert.equal(metadataCacheSeconds({ 'cache-control': 'no-cache, max-age=3600' }), min);
  assert.equal(
    metadataCacheSeconds({ date: 'Mon, 21 Dec 2026 12:00:00 GMT', expires: 'Mon, 21 Dec 2026 14:00:00 GMT' }),
    7200
  );
  assert.equal(metadataCacheSeconds({ date: 'Mon, 21 Dec 2026 12:00:00 GMT', expires: '0' }), min);
});

// --- SSRF guard ---------------------------------------------------------------------------------------------

test('only public unicast addresses are fetched from', () => {
  for (const address of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of [
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '192.0.2.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fe80::1%en0',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    '2001:db8::1',
    '2001::1',
    '2002:7f00:1::1',
    'not-an-ip',
    '',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('a host is refused if any of its addresses is not public (DNS rebinding)', async () => {
  const resolver = (answers: string[]) => async () => answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  const ok = await resolvePublicAddresses('claude.ai', resolver(['160.79.104.10', '2607:6bc0::10']));
  assert.deepEqual(ok.map((a) => a.family), [4, 6]);

  for (const answers of [['127.0.0.1'], ['160.79.104.10', '10.0.0.1'], ['::1'], []]) {
    await assert.rejects(resolvePublicAddresses('evil.example', resolver(answers)), (error: unknown) => {
      assert.ok(error instanceof MetadataFetchError);
      return true;
    });
  }
  await assert.rejects(resolvePublicAddresses('[::1]'), { kind: 'blocked_address' });
  await assert.rejects(resolvePublicAddresses('169.254.169.254'), { kind: 'blocked_address' });
});

test('the real fetcher refuses before connecting: private targets, IP literals, http', async () => {
  let resolved = 0;
  const fetch = createMetadataFetch({
    resolve: async () => {
      resolved++;
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  const limits = { maxBytes: CIMD_MAX_BYTES, timeoutMs: 1000 };
  await assert.rejects(fetch(new URL('https://localhost.example/client.json'), limits), { kind: 'blocked_address' });
  assert.equal(resolved, 1);
  await assert.rejects(fetch(new URL('https://10.1.2.3/client.json'), limits), { kind: 'blocked_address' });
  await assert.rejects(fetch(new URL('https://[fd00::1]/client.json'), limits), { kind: 'blocked_address' });
  await assert.rejects(fetch(new URL('http://app.example.com/client.json'), limits), { kind: 'blocked_address' });
  assert.equal(resolved, 1);
});

// --- redirect URIs ----------------------------------------------------------------------------------------------

test('redirect URIs match exactly, except the port of a loopback URI', () => {
  const registered = [CALLBACK, 'http://127.0.0.1/callback', 'http://localhost:3000/cb?x=1'];
  assert.equal(redirectUriMatches(registered, CALLBACK), true);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1:53121/callback'), true);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1/callback'), true);
  assert.equal(redirectUriMatches(registered, 'http://localhost:4123/cb?x=1'), true);
  assert.equal(redirectUriMatches(registered, 'https://claude.ai:8443/api/mcp/auth_callback'), false);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1:53121/callback/other'), false);
  assert.equal(redirectUriMatches(registered, 'http://localhost:53121/callback'), false);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1:53121/callback#x'), false);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1.evil.example:80/callback'), false);
});

// --- resolving clients ---------------------------------------------------------------------------------------------

test('first use fetches and stores the client; the stored copy is used until it expires', async () => {
  const store = new MemoryStore();
  const { fetch, urls } = scriptedFetch(
    json(claudeDocument(), { 'cache-control': 'max-age=600' }),
    json(claudeDocument({ client_name: 'Claude (renamed)', redirect_uris: [CALLBACK, 'https://claude.com/api/mcp/auth_callback'] }))
  );

  const first = await resolveClient(store, CLIENT_ID, { fetchMetadata: fetch, now: T0, ownOrigin: ORIGIN });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.client.registration_type, 'metadata_document');
  assert.equal(first.client.client_secret_hash, null);
  assert.equal(first.client.metadata_fetched_at, T0.toISOString());
  assert.equal(first.client.metadata_expires_at, at(600).toISOString());
  assert.deepEqual(urls, [CLIENT_ID]);
  assert.equal((await store.getClient(CLIENT_ID))?.client_name, 'Claude');

  const cached = await resolveClient(store, CLIENT_ID, { fetchMetadata: fetch, now: at(599) });
  assert.equal(cached.ok, true);
  assert.equal(urls.length, 1);

  const refreshed = await resolveClient(store, CLIENT_ID, { fetchMetadata: fetch, now: at(600) });
  assert.equal(refreshed.ok, true);
  assert.equal(urls.length, 2);
  const stored = await store.getClient(CLIENT_ID);
  assert.equal(stored?.client_name, 'Claude (renamed)');
  assert.equal(stored?.redirect_uris.length, 2);
  assert.equal(stored?.created_at, T0.toISOString());
});

test('fetch failures: transient ones keep the stored copy; refusals are never cached', async () => {
  const store = new MemoryStore();
  const unavailable = await resolveClient(store, CLIENT_ID, {
    fetchMetadata: scriptedFetch(new MetadataFetchError('timeout', 'slow')).fetch,
    now: T0,
  });
  assert.deepEqual(unavailable.ok ? null : unavailable.reason, 'unavailable');
  assert.equal(store.clients.size, 0);

  await resolveClient(store, CLIENT_ID, { fetchMetadata: scriptedFetch(json(claudeDocument())).fetch, now: T0 });
  const later = at(CIMD_CACHE_SECONDS.max + 1);
  for (const failure of [
    new MetadataFetchError('network', 'reset'),
    new MetadataFetchError('timeout', 'slow'),
    { status: 503, headers: {}, body: '' },
    { status: 429, headers: {}, body: '' },
  ]) {
    const result = await resolveClient(store, CLIENT_ID, { fetchMetadata: scriptedFetch(failure).fetch, now: later });
    assert.equal(result.ok, true, JSON.stringify(failure));
  }

  const refusals: Array<[MetadataHttpResponse | Error, RegExp]> = [
    [{ status: 404, headers: {}, body: '' }, /HTTP 404/],
    [{ status: 302, headers: { location: 'https://evil.example/c.json' }, body: '' }, /redirect/],
    [{ status: 200, headers: { 'content-type': 'text/html' }, body: '{}' }, /application\/json/],
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: '{not json' }, /valid JSON/],
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: ' '.repeat(CIMD_MAX_BYTES + 1) }, /larger/],
    [new MetadataFetchError('too_large', 'big'), /larger/],
    [new MetadataFetchError('blocked_address', 'private'), /address/],
    [json(claudeDocument({ client_secret: 'x' })), /secret/],
  ];
  for (const [answer, pattern] of refusals) {
    const result = await resolveClient(store, CLIENT_ID, { fetchMetadata: scriptedFetch(answer).fetch, now: later });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'invalid');
      assert.match(result.description, pattern);
    }
  }
  // application/<something>+json is JSON too.
  const vendorJson = await resolveClient(store, CLIENT_ID, {
    fetchMetadata: scriptedFetch({ ...json(claudeDocument()), headers: { 'content-type': 'application/oauth-client+json; charset=utf-8' } }).fetch,
    now: later,
  });
  assert.equal(vendorJson.ok, true);
});

test('invalid client_id URLs and registered ids are never fetched', async () => {
  const store = new MemoryStore();
  const { fetch, urls } = scriptedFetch();
  const bad = await resolveClient(store, 'https://app.example.com/', { fetchMetadata: fetch, now: T0 });
  assert.equal(bad.ok ? null : bad.reason, 'invalid');
  const self = await resolveClient(store, `${ORIGIN}/client.json`, { fetchMetadata: fetch, now: T0, ownOrigin: ORIGIN });
  assert.equal(self.ok ? null : self.reason, 'invalid');
  const unknown = await resolveClient(store, 'bvcl_unknown', { fetchMetadata: fetch, now: T0 });
  assert.equal(unknown.ok ? null : unknown.reason, 'unknown');
  const knownOnly = await resolveClient(store, CLIENT_ID, { fetchMetadata: fetch, now: T0, knownOnly: true });
  assert.equal(knownOnly.ok ? null : knownOnly.reason, 'unknown');
  assert.deepEqual(urls, []);
});

// --- the whole flow -------------------------------------------------------------------------------------------------

function authorizeQuery(extra: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: CALLBACK,
    state: 'st',
    code_challenge: s256(VERIFIER),
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...extra,
  });
}

async function signIn(store: MemoryStore, fetch: MetadataFetch) {
  const { validation } = await loadAuthorizeRequest(store, authorizeQuery(), ORIGIN, { fetchMetadata: fetch, now: T0 });
  assert.equal(validation.ok, true, JSON.stringify(validation));
  if (!validation.ok) throw new Error('unreachable');
  const code = await createAuthorizationCode(store, validation.request, USER, T0);
  const form = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: CALLBACK,
    client_id: CLIENT_ID,
    code_verifier: VERIFIER,
    resource: RESOURCE,
  };
  const result = await handleTokenRequest(store, form, null, at(5), { fetchMetadata: fetch });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body as { access_token: string; refresh_token: string; scope: string };
}

test('CIMD client: authorize → token → MCP access → refresh → revoke, alongside a DCR client', async () => {
  const store = new MemoryStore();
  const { fetch, urls } = scriptedFetch(json(claudeDocument(), { 'cache-control': 'max-age=3600' }));

  const tokens = await signIn(store, fetch);
  assert.deepEqual(urls, [CLIENT_ID]);
  assert.equal(tokens.scope, 'mcp');
  const grant = [...store.grants.values()][0];
  assert.equal(grant.client_id, CLIENT_ID);

  const access = await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(10));
  assert.deepEqual(access.ok && { userId: access.userId, clientId: access.clientId }, { userId: USER, clientId: CLIENT_ID });

  const refreshed = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID },
    null,
    at(60),
    { fetchMetadata: fetch }
  );
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(urls.length, 1); // still within the cache lifetime

  const newRefresh = (refreshed.body as { refresh_token: string }).refresh_token;
  const revoked = await handleRevocationRequest(store, { token: newRefresh, client_id: CLIENT_ID }, null, at(70), { fetchMetadata: fetch });
  assert.equal(revoked.status, 200);
  assert.equal(store.grants.get(grant.id)?.revoked_at, at(70).toISOString());

  // Dynamic registration still works next to it.
  const dcr = await registerClient(store, { client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }, T0);
  assert.equal(dcr.status, 201);
  const dcrClient = store.clients.get((dcr.body as { client_id: string }).client_id);
  assert.equal(dcrClient?.registration_type, 'dynamic');
  assert.equal(dcrClient?.metadata_expires_at, null);
});

test('the authorization endpoint shows document problems instead of redirecting', async () => {
  const store = new MemoryStore();
  const cases: Array<[MetadataHttpResponse | Error, string]> = [
    [json(claudeDocument({ redirect_uris: ['https://other.example/cb'] })), 'invalid_request'],
    [json(claudeDocument({ client_id: 'https://evil.example/c.json' })), 'invalid_client'],
    [new MetadataFetchError('timeout', 'slow'), 'temporarily_unavailable'],
    [{ status: 301, headers: { location: 'https://evil.example/' }, body: '' }, 'invalid_client'],
  ];
  for (const [answer, error] of cases) {
    const { validation } = await loadAuthorizeRequest(store, authorizeQuery(), ORIGIN, {
      fetchMetadata: scriptedFetch(answer).fetch,
      now: T0,
    });
    assert.equal(validation.ok, false);
    if (!validation.ok) {
      assert.equal(validation.kind, 'show');
      assert.equal(validation.error, error);
    }
    store.clients.clear();
  }
});

test('token endpoint: CIMD clients are public, and must have been through authorization first', async () => {
  const store = new MemoryStore();
  const { fetch } = scriptedFetch(json(claudeDocument()));
  const tokens = await signIn(store, fetch);

  const withSecret = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID, client_secret: 'guess' },
    null,
    at(60),
    { fetchMetadata: fetch }
  );
  assert.equal(withSecret.status, 401);
  assert.equal((withSecret.body as { error: string }).error, 'invalid_client');

  const basic = `Basic ${Buffer.from(`${encodeURIComponent(CLIENT_ID)}:guess`).toString('base64')}`;
  const withBasic = await handleTokenRequest(store, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, basic, at(60), {
    fetchMetadata: fetch,
  });
  assert.equal(withBasic.status, 401);

  const stranger = scriptedFetch();
  const unknown = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: 'https://evil.example/client.json' },
    null,
    at(60),
    { fetchMetadata: stranger.fetch }
  );
  assert.equal(unknown.status, 401);
  assert.deepEqual(stranger.urls, []);
});

test('expired metadata is fetched again at the token endpoint; a changed client_id revokes the grants', async () => {
  const store = new MemoryStore();
  const tokens = await signIn(store, scriptedFetch(json(claudeDocument(), { 'cache-control': 'max-age=60' })).fetch);
  const refresh = (now: Date, fetch: MetadataFetch) =>
    handleTokenRequest(store, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID }, null, now, {
      fetchMetadata: fetch,
    });

  // Transient failure after expiry: the stored copy still works.
  const down = scriptedFetch(new MetadataFetchError('network', 'reset'));
  const ok = await refresh(at(120), down.fetch);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(down.urls.length, 1);
  const next = (ok.body as { refresh_token: string }).refresh_token;

  // The document now claims another identity: refused, and every grant of the client is revoked.
  const hijacked = scriptedFetch(json(claudeDocument({ client_id: 'https://claude.ai/other.json' })));
  const refused = await handleTokenRequest(
    store,
    { grant_type: 'refresh_token', refresh_token: next, client_id: CLIENT_ID },
    null,
    at(240),
    { fetchMetadata: hijacked.fetch }
  );
  assert.equal(refused.status, 401);
  assert.equal((refused.body as { error: string }).error, 'invalid_client');
  for (const grant of store.grants.values()) assert.ok(grant.revoked_at);
  for (const token of store.tokens.values()) assert.ok(token.revoked_at);
});

test('a loopback redirect URI with a run-time port works end to end', async () => {
  const store = new MemoryStore();
  const nativeId = 'https://tools.example.com/cli/client.json';
  const doc = { client_id: nativeId, client_name: 'CLI', redirect_uris: ['http://127.0.0.1/callback'], grant_types: ['authorization_code'] };
  const fetch = scriptedFetch(json(doc)).fetch;
  const query = authorizeQuery({ client_id: nativeId, redirect_uri: 'http://127.0.0.1:49152/callback' });
  const { validation } = await loadAuthorizeRequest(store, query, ORIGIN, { fetchMetadata: fetch, now: T0 });
  assert.equal(validation.ok, true, JSON.stringify(validation));
  if (!validation.ok) return;
  assert.equal(validation.request.redirectUri, 'http://127.0.0.1:49152/callback');
  const code = await createAuthorizationCode(store, validation.request, USER, T0);
  const result = await handleTokenRequest(
    store,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://127.0.0.1:49152/callback',
      client_id: nativeId,
      code_verifier: VERIFIER,
    },
    null,
    at(5),
    { fetchMetadata: fetch }
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // grant_types without refresh_token: no refresh token.
  assert.equal('refresh_token' in (result.body as object), false);
});
