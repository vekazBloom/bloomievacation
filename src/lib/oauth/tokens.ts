import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hashApiToken } from '@/lib/mcp/tokens';

/**
 * Distinct prefixes from the personal `bv_` tokens, so the MCP route can tell the two apart
 * without a database round trip and leaked values are easy to recognise.
 */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'bvo_';
export const OAUTH_REFRESH_TOKEN_PREFIX = 'bvr_';
export const OAUTH_CODE_PREFIX = 'bvc_';
export const OAUTH_CLIENT_ID_PREFIX = 'bvcl_';
export const OAUTH_CLIENT_SECRET_PREFIX = 'bvcs_';

const SECRET_BYTES = 32;
const CLIENT_ID_BYTES = 16;

/** 256-bit random value with a prefix, plus its SHA-256 hash (the only thing we store). */
export function generateOAuthSecret(prefix: string) {
  const value = prefix + randomBytes(SECRET_BYTES).toString('base64url');
  return { value, hash: hashOAuthSecret(value) };
}

export function generateClientId() {
  return OAUTH_CLIENT_ID_PREFIX + randomBytes(CLIENT_ID_BYTES).toString('base64url');
}

/** Same hashing as `bv_` tokens: 256-bit random input, so plain SHA-256 is enough. */
export const hashOAuthSecret = hashApiToken;

const SECRET_BODY = '[A-Za-z0-9_-]{43}';
const ACCESS_TOKEN_RE = new RegExp(`^${OAUTH_ACCESS_TOKEN_PREFIX}${SECRET_BODY}$`);

export function looksLikeOAuthAccessToken(value: string) {
  return ACCESS_TOKEN_RE.test(value);
}

export function hasPrefixedSecretShape(value: string | null | undefined, prefix: string) {
  return typeof value === 'string' && new RegExp(`^${prefix}${SECRET_BODY}$`).test(value);
}

/** Any bearer value, without judging its shape. */
export function extractBearerValue(header: string | null | undefined) {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** RFC 7636: S256 of a verifier is 32 bytes, i.e. 43 base64url characters. */
export function isValidS256Challenge(challenge: string | null | undefined) {
  return typeof challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(challenge);
}

export function isValidCodeVerifier(verifier: string | null | undefined) {
  return typeof verifier === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier);
}

export function s256(verifier: string) {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function verifyPkceS256(verifier: string | null | undefined, challenge: string) {
  if (!isValidCodeVerifier(verifier)) return false;
  return safeEqual(s256(verifier as string), challenge);
}

export function safeEqual(a: string, b: string) {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
