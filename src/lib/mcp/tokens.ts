import { createHash, randomBytes } from 'node:crypto';

/** Every token starts with this, so leaked tokens are easy to recognise (and to scan for). */
export const API_TOKEN_PREFIX = 'bv_';
const TOKEN_BYTES = 32;
/** How much of the token we keep in plaintext to help people tell tokens apart. */
const DISPLAY_PREFIX_LENGTH = 10;

export const API_TOKEN_EXPIRY_OPTIONS = [30, 90, 365] as const;

export const MAX_ACTIVE_TOKENS_PER_USER = 10;

export function generateApiToken() {
  const token = API_TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString('base64url');
  return {
    token,
    hash: hashApiToken(token),
    displayPrefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
  };
}

/**
 * Tokens are 256-bit random, so a plain SHA-256 (no salt, no slow KDF) is enough and lets us
 * look a token up by its hash with an indexed equality query.
 */
export function hashApiToken(token: string) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Cheap shape check before we touch the database. */
export function looksLikeApiToken(value: string) {
  return /^bv_[A-Za-z0-9_-]{40,60}$/.test(value);
}

/** Pull the token out of an `Authorization: Bearer <token>` header. */
export function parseBearerToken(header: string | null | undefined) {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  if (!match) return null;
  return looksLikeApiToken(match[1]) ? match[1] : null;
}

export function expiresAtFromDays(days: number | null, now = new Date()) {
  if (days === null) return null;
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export type ApiTokenState = {
  expires_at: string | null;
  revoked_at: string | null;
};

export function isApiTokenActive(token: ApiTokenState, now = new Date()) {
  if (token.revoked_at) return false;
  if (token.expires_at && new Date(token.expires_at).getTime() <= now.getTime()) return false;
  return true;
}

/** `last_used_at` is informational; writing it on every call would be a write per tool call. */
export function shouldTouchLastUsed(lastUsedAt: string | null, now = new Date(), minIntervalMs = 5 * 60 * 1000) {
  if (!lastUsedAt) return true;
  return now.getTime() - new Date(lastUsedAt).getTime() >= minIntervalMs;
}
