import assert from 'node:assert/strict';
import test from 'node:test';
import {
  expiresAtFromDays,
  generateApiToken,
  hashApiToken,
  isApiTokenActive,
  looksLikeApiToken,
  parseBearerToken,
  shouldTouchLastUsed,
} from '../src/lib/mcp/tokens';

test('generated tokens have the bv_ shape, a stable hash and a short display prefix', () => {
  const { token, hash, displayPrefix } = generateApiToken();
  assert.ok(looksLikeApiToken(token), token);
  assert.equal(hash, hashApiToken(token));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(displayPrefix, token.slice(0, 10));
  assert.ok(!hash.includes(token));
});

test('generated tokens are unique', () => {
  const seen = new Set(Array.from({ length: 50 }, () => generateApiToken().token));
  assert.equal(seen.size, 50);
});

test('parseBearerToken accepts only well-formed bearer tokens', () => {
  const { token } = generateApiToken();
  assert.equal(parseBearerToken(`Bearer ${token}`), token);
  assert.equal(parseBearerToken(`bearer   ${token}  `), token);
  assert.equal(parseBearerToken(null), null);
  assert.equal(parseBearerToken(''), null);
  assert.equal(parseBearerToken(token), null);
  assert.equal(parseBearerToken('Bearer sk-not-ours'), null);
  assert.equal(parseBearerToken(`Basic ${token}`), null);
  assert.equal(parseBearerToken(`Bearer ${token} extra`), null);
});

test('isApiTokenActive rejects revoked and expired tokens', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  assert.equal(isApiTokenActive({ expires_at: null, revoked_at: null }, now), true);
  assert.equal(isApiTokenActive({ expires_at: '2026-12-22T00:00:00Z', revoked_at: null }, now), true);
  assert.equal(isApiTokenActive({ expires_at: '2026-12-21T12:00:00Z', revoked_at: null }, now), false);
  assert.equal(isApiTokenActive({ expires_at: null, revoked_at: '2026-12-01T00:00:00Z' }, now), false);
});

test('expiresAtFromDays', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  assert.equal(expiresAtFromDays(null, now), null);
  assert.equal(expiresAtFromDays(30, now), '2027-01-20T12:00:00.000Z');
});

test('shouldTouchLastUsed throttles writes', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  assert.equal(shouldTouchLastUsed(null, now), true);
  assert.equal(shouldTouchLastUsed('2026-12-21T11:58:00Z', now), false);
  assert.equal(shouldTouchLastUsed('2026-12-21T11:50:00Z', now), true);
});
