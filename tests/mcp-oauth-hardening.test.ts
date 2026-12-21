/**
 * Hardening of the OAuth server: the registration rate limit, "Connected apps" on the profile page
 * (list and disconnect), and the cleanup cron. Uses the in-memory store from the flow tests.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readAuthorizeParams, validateAuthorizeRequest } from '../src/lib/oauth/authorize';
import { OAUTH_RETENTION, REGISTRATION_RATE_LIMIT, REGISTRATION_RATE_WINDOW_SECONDS } from '../src/lib/oauth/config';
import { hashRegistrationRateKey, registrationRateKey } from '../src/lib/oauth/rate-limit';
import {
  authenticateOAuthAccessToken,
  createAuthorizationCode,
  disconnectConnectedApp,
  handleTokenRequest,
  listConnectedApps,
  oauthPurgeCutoffs,
  purgeExpiredOAuthData,
  registerClient,
} from '../src/lib/oauth/service';
import type { OAuthClientRecord, OAuthTokenRecord } from '../src/lib/oauth/store';
import { s256 } from '../src/lib/oauth/tokens';
import { MemoryStore } from './helpers/oauth-memory-store';

const ORIGIN = 'https://bloomievacation.vercel.app';
const RESOURCE = `${ORIGIN}/api/mcp`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const USER = '11111111-1111-1111-1111-111111111111';
const OTHER_USER = '22222222-2222-2222-2222-222222222222';
const VERIFIER = 'v'.repeat(20) + '-._~' + 'x'.repeat(30);
const DAY = 24 * 60 * 60;

const T0 = new Date('2026-12-21T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const iso = (seconds: number) => at(seconds).toISOString();

const METADATA = { client_name: 'Claude', client_uri: 'https://claude.ai', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' };

async function register(store: MemoryStore, when = T0, registrationIpHash: string | null = null) {
  const result = await registerClient(store, METADATA, when, { registrationIpHash });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return (result.body as { client_id: string }).client_id;
}

async function authorize(store: MemoryStore, clientId: string, userId = USER, when = T0) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    state: 'st',
    code_challenge: s256(VERIFIER),
    code_challenge_method: 'S256',
    resource: RESOURCE,
  });
  const { params, duplicate } = readAuthorizeParams(query);
  const validation = validateAuthorizeRequest(params, duplicate, await store.getClient(clientId), RESOURCE);
  if (!validation.ok) throw new Error(JSON.stringify(validation));
  return createAuthorizationCode(store, validation.request, userId, when);
}

type Tokens = { access_token: string; refresh_token: string };

async function connect(store: MemoryStore, userId = USER, when = T0) {
  const clientId = await register(store, when);
  const code = await authorize(store, clientId, userId, when);
  const result = await handleTokenRequest(
    store,
    { grant_type: 'authorization_code', code, client_id: clientId, code_verifier: VERIFIER, redirect_uri: CALLBACK },
    null,
    new Date(when.getTime() + 5000)
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const grantId = [...store.grants.values()].find((grant) => grant.client_id === clientId)!.id;
  return { clientId, grantId, tokens: result.body as Tokens };
}

function refresh(store: MemoryStore, clientId: string, refreshToken: string, when: Date) {
  return handleTokenRequest(store, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }, null, when);
}

// --- registration rate limit ---------------------------------------------------------------------

test('registration is limited per address; the 429 says when to retry', async () => {
  const store = new MemoryStore();
  const address = hashRegistrationRateKey('203.0.113.7');
  for (let i = 0; i < REGISTRATION_RATE_LIMIT; i += 1) await register(store, at(i), address);

  const now = at(REGISTRATION_RATE_LIMIT);
  const limited = await registerClient(store, METADATA, now, { registrationIpHash: address });
  assert.equal(limited.status, 429);
  const body = limited.body as { error: string; error_description: string };
  assert.equal(body.error, 'temporarily_unavailable');
  assert.match(body.error_description, /Too many client registrations/);
  assert.equal(limited.headers?.['Cache-Control'], 'no-store');
  // The oldest registration (at T0) leaves the window at T0 + window.
  const retryAfter = Number(limited.headers?.['Retry-After']);
  assert.equal(retryAfter, REGISTRATION_RATE_WINDOW_SECONDS - REGISTRATION_RATE_LIMIT);
  assert.equal(store.clients.size, REGISTRATION_RATE_LIMIT, 'nothing inserted over the limit');

  // Other addresses are not affected.
  await register(store, now, hashRegistrationRateKey('198.51.100.4'));

  // Invalid metadata is still a 400, not a 429.
  const invalid = await registerClient(store, { redirect_uris: [] }, now, { registrationIpHash: address });
  assert.equal(invalid.status, 400);

  // Retrying after Retry-After works again.
  await register(store, new Date(now.getTime() + retryAfter * 1000), address);
});

test('registration stores the address hash, never the address', async () => {
  const store = new MemoryStore();
  const hash = hashRegistrationRateKey('203.0.113.7');
  const clientId = await register(store, T0, hash);
  assert.equal(store.clients.get(clientId)?.registration_ip_hash, hash);
  assert.ok(!JSON.stringify([...store.clients.values()]).includes('203.0.113.7'));
  // Without an address (direct calls in tests) nothing is limited or stored.
  const plain = await register(store, T0, null);
  assert.equal(store.clients.get(plain)?.registration_ip_hash, null);
});

test('registrationRateKey reads the platform headers and buckets IPv6 per /64', () => {
  const key = (headers: Record<string, string>) => registrationRateKey(new Headers(headers));
  assert.equal(key({ 'x-real-ip': '203.0.113.7' }), '203.0.113.7');
  assert.equal(key({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }), '203.0.113.7');
  assert.equal(key({ 'x-real-ip': '198.51.100.4', 'x-forwarded-for': '203.0.113.7' }), '198.51.100.4');
  assert.equal(key({ 'x-real-ip': ' 203.0.113.7 ' }), '203.0.113.7');

  assert.equal(key({ 'x-real-ip': '2001:db8:1:2:aaaa::1' }), '2001:db8:1:2::/64');
  assert.equal(key({ 'x-real-ip': '2001:0DB8:0001:0002:ffff:ffff:ffff:ffff' }), '2001:db8:1:2::/64');
  assert.equal(key({ 'x-real-ip': '[2001:db8::1]' }), '2001:db8:0:0::/64');
  assert.equal(key({ 'x-real-ip': 'fe80::1%eth0' }), 'fe80:0:0:0::/64');
  assert.equal(key({ 'x-real-ip': '::ffff:198.51.100.4' }), '198.51.100.4');

  for (const bad of ['not-an-ip', '999.1.1.1', '1.2.3', '2001:db8::1::2', '1:2:3:4:5:6:7:8:9', '']) {
    assert.equal(key({ 'x-real-ip': bad }), 'unknown', bad);
  }
  assert.equal(key({}), 'unknown');
});

test('hashRegistrationRateKey is a stable SHA-256 hex digest per key', () => {
  const a = hashRegistrationRateKey('203.0.113.7');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, hashRegistrationRateKey('203.0.113.7'));
  assert.notEqual(a, hashRegistrationRateKey('203.0.113.8'));
});

// --- connected apps --------------------------------------------------------------------------------

test('connected apps lists live grants with the client name, connected and last used times', async () => {
  const store = new MemoryStore();
  const { clientId, grantId, tokens } = await connect(store);

  let apps = await listConnectedApps(store, USER, at(10));
  assert.deepEqual(apps, [
    { id: grantId, client_name: 'Claude', client_uri: 'https://claude.ai', created_at: iso(0), last_used_at: iso(5) },
  ]);

  // Every refresh moves "last used".
  const refreshed = await refresh(store, clientId, tokens.refresh_token, at(4000));
  assert.equal(refreshed.status, 200);
  apps = await listConnectedApps(store, USER, at(4001));
  assert.equal(apps[0].last_used_at, iso(4000));
});

test('connected apps leaves out revoked, unfinished, expired and other users\' grants; newest first', async () => {
  const store = new MemoryStore();
  const older = await connect(store, USER, T0);
  const newer = await connect(store, USER, at(60));
  const revoked = await connect(store, USER, at(120));
  await store.revokeGrant(revoked.grantId, iso(130));
  await connect(store, OTHER_USER, T0);
  // Clicked Allow, but the code was never exchanged: no tokens, not connected.
  await authorize(store, await register(store), USER, at(30));

  const apps = await listConnectedApps(store, USER, at(200));
  assert.deepEqual(
    apps.map((app) => app.id),
    [newer.grantId, older.grantId]
  );

  // Unused for longer than the refresh token lifetime: nothing left to connect with.
  assert.deepEqual(await listConnectedApps(store, USER, at(31 * DAY)), []);
});

test('disconnect revokes the grant and all its tokens', async () => {
  const store = new MemoryStore();
  const { clientId, grantId, tokens } = await connect(store);

  assert.equal(await disconnectConnectedApp(store, USER, grantId, at(10)), true);
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(11))).ok, false);
  const result = await refresh(store, clientId, tokens.refresh_token, at(12));
  assert.equal((result.body as { error: string }).error, 'invalid_grant');
  assert.equal(store.grants.get(grantId)?.revoked_at, iso(10));
  assert.deepEqual(await listConnectedApps(store, USER, at(13)), []);

  // A second disconnect finds nothing to do.
  assert.equal(await disconnectConnectedApp(store, USER, grantId, at(14)), false);
});

test('disconnect cannot touch someone else\'s grant', async () => {
  const store = new MemoryStore();
  const { grantId, tokens } = await connect(store, OTHER_USER);

  assert.equal(await disconnectConnectedApp(store, USER, grantId, at(10)), false);
  assert.equal(await disconnectConnectedApp(store, USER, randomUUID(), at(10)), false);
  assert.equal(store.grants.get(grantId)?.revoked_at, null);
  assert.equal((await authenticateOAuthAccessToken(store, tokens.access_token, RESOURCE, at(11))).ok, true);
});

// --- cleanup ---------------------------------------------------------------------------------------

test('cleanup cutoffs follow OAUTH_RETENTION', () => {
  const now = at(100 * DAY);
  assert.deepEqual(oauthPurgeCutoffs(now), {
    codesExpiredBefore: iso(100 * DAY - OAUTH_RETENTION.expiredCodesSeconds),
    tokensEndedBefore: iso(100 * DAY - OAUTH_RETENTION.endedTokensSeconds),
    unusedClientsCreatedBefore: iso(100 * DAY - OAUTH_RETENTION.unusedClientsSeconds),
    registrationIpsBefore: iso(100 * DAY - OAUTH_RETENTION.registrationIpSeconds),
  });
  assert.equal(OAUTH_RETENTION.expiredCodesSeconds, DAY);
  assert.equal(OAUTH_RETENTION.endedTokensSeconds, 7 * DAY);
  assert.equal(OAUTH_RETENTION.unusedClientsSeconds, 30 * DAY);
});

function clientRow(id: string, createdAt: number, registrationIpHash: string | null = null): OAuthClientRecord {
  return {
    client_id: id,
    client_secret_hash: null,
    client_name: id,
    client_uri: null,
    redirect_uris: [CALLBACK],
    grant_types: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: 'none',
    software_id: null,
    software_version: null,
    registration_ip_hash: registrationIpHash,
    created_at: iso(createdAt),
  };
}

function tokenRow(
  name: string,
  kind: 'access' | 'refresh',
  grantId: string,
  clientId: string,
  times: { expires: number; revoked?: number; rotated?: boolean }
): OAuthTokenRecord {
  return {
    id: name,
    token_hash: `hash-${name}`,
    kind,
    grant_id: grantId,
    client_id: clientId,
    user_id: USER,
    scope: 'mcp',
    resource: RESOURCE,
    created_at: iso(times.expires - (kind === 'access' ? 3600 : 30 * DAY)),
    expires_at: iso(times.expires),
    revoked_at: times.revoked === undefined ? null : iso(times.revoked),
    replaced_by: times.rotated ? randomUUID() : null,
  };
}

test('cleanup deletes expired codes, ended tokens and unused clients; keeps everything else', async () => {
  const store = new MemoryStore();
  const NOW = 100 * DAY;

  // A client with a grant, older than 30 days: kept, whatever happens to its tokens.
  await store.insertClient(clientRow('used-old', NOW - 60 * DAY));
  const grantId = randomUUID();
  await store.insertGrant({
    id: grantId,
    client_id: 'used-old',
    user_id: USER,
    scope: 'mcp',
    resource: RESOURCE,
    created_at: iso(NOW - 60 * DAY),
    last_used_at: null,
    revoked_at: null,
  });
  // Never got a grant: deleted after 30 days, kept before.
  await store.insertClient(clientRow('unused-31d', NOW - 31 * DAY));
  await store.insertClient(clientRow('unused-29d', NOW - 29 * DAY));
  // Registration addresses: cleared after a day.
  await store.insertClient(clientRow('ip-2d', NOW - 2 * DAY, 'hash-a'));
  await store.insertClient(clientRow('ip-1h', NOW - 3600, 'hash-b'));

  const code = (hash: string, expires: number) =>
    store.insertCode({
      code_hash: hash,
      grant_id: grantId,
      client_id: 'used-old',
      user_id: USER,
      redirect_uri: CALLBACK,
      code_challenge: s256(VERIFIER),
      scope: 'mcp',
      resource: RESOURCE,
      created_at: iso(expires - 600),
      expires_at: iso(expires),
      used_at: null,
    });
  await code('code-expired-2d', NOW - 2 * DAY);
  await code('code-expired-1h', NOW - 3600);
  await code('code-live', NOW + 300);

  const t = (name: string, kind: 'access' | 'refresh', times: { expires: number; revoked?: number; rotated?: boolean }) =>
    tokenRow(name, kind, grantId, 'used-old', times);
  await store.insertTokens([
    t('access-expired-8d', 'access', { expires: NOW - 8 * DAY }),
    t('access-expired-6d', 'access', { expires: NOW - 6 * DAY }),
    t('access-live', 'access', { expires: NOW + 1800 }),
    t('refresh-revoked-8d', 'refresh', { expires: NOW + 10 * DAY, revoked: NOW - 8 * DAY }),
    t('refresh-revoked-6d', 'refresh', { expires: NOW + 10 * DAY, revoked: NOW - 6 * DAY }),
    // Rotated 20 days ago but not expired yet: still needed to detect a replay.
    t('refresh-rotated-live', 'refresh', { expires: NOW + 10 * DAY, revoked: NOW - 20 * DAY, rotated: true }),
    t('refresh-rotated-expired-8d', 'refresh', { expires: NOW - 8 * DAY, revoked: NOW - 38 * DAY, rotated: true }),
    t('refresh-live', 'refresh', { expires: NOW + 20 * DAY }),
  ]);

  const counts = await purgeExpiredOAuthData(store, at(NOW));
  assert.deepEqual(counts, { codes: 1, tokens: 3, clients: 1, registrationIps: 1 });

  assert.deepEqual([...store.codes.keys()].sort(), ['code-expired-1h', 'code-live']);
  assert.deepEqual(
    [...store.tokens.keys()].sort(),
    ['access-expired-6d', 'access-live', 'refresh-live', 'refresh-revoked-6d', 'refresh-rotated-live']
  );
  assert.deepEqual([...store.clients.keys()].sort(), ['ip-1h', 'ip-2d', 'unused-29d', 'used-old']);
  assert.equal(store.clients.get('ip-2d')?.registration_ip_hash, null);
  assert.equal(store.clients.get('ip-1h')?.registration_ip_hash, 'hash-b');
  assert.equal(store.grants.size, 1, 'grants are kept');

  // Running it again finds nothing more.
  assert.deepEqual(await purgeExpiredOAuthData(store, at(NOW)), { codes: 0, tokens: 0, clients: 0, registrationIps: 0 });
});

test('cleanup keeps a live connection working and keeps refresh token reuse detection', async () => {
  const store = new MemoryStore();
  const { clientId, tokens } = await connect(store);

  // Used daily for 10 days: every refresh rotates the refresh token.
  let current = tokens;
  for (let day = 1; day <= 10; day += 1) {
    const result = await refresh(store, clientId, current.refresh_token, at(day * DAY));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    current = result.body as Tokens;
    await purgeExpiredOAuthData(store, at(day * DAY + 60));
  }

  // The current tokens survive every cleanup.
  assert.equal((await authenticateOAuthAccessToken(store, current.access_token, RESOURCE, at(10 * DAY + 120))).ok, true);
  assert.equal((await listConnectedApps(store, USER, at(10 * DAY + 120))).length, 1);

  // The very first refresh token was rotated 10 days ago, beyond the 7-day token retention, but it
  // has not expired, so it is still known: replaying it is detected and disconnects everything.
  const replay = await refresh(store, clientId, tokens.refresh_token, at(10 * DAY + 180));
  assert.equal((replay.body as { error: string }).error, 'invalid_grant');
  assert.equal((await authenticateOAuthAccessToken(store, current.access_token, RESOURCE, at(10 * DAY + 181))).ok, false);
});
