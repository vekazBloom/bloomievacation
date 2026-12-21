/**
 * OAuth 2.1 for the MCP endpoint, following the MCP authorization spec (revision 2026-07-28):
 * the app is both the protected resource (/api/mcp) and its own authorization server.
 *
 * Every URL is derived from the origin the request came in on, so production, preview deployments
 * and localhost each advertise themselves, and a token issued on one host is not accepted on another.
 */

/** The only scope. What a token can do is decided by the user's role, exactly as for `bv_` tokens. */
export const OAUTH_SCOPE = 'mcp';
export const MCP_RESOURCE_PATH = '/api/mcp';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/** Sliding: every refresh issues a new refresh token with a fresh 30 days. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const AUTHORIZATION_CODE_TTL_SECONDS = 10 * 60;
/**
 * A refresh token presented again within this many seconds of being rotated is refused without
 * revoking the grant, so a client that retries a refresh after a network error is not logged out.
 * Later reuse is treated as theft and revokes every token of the grant.
 */
export const REFRESH_REUSE_GRACE_SECONDS = 30;

/**
 * Dynamic client registration is open (RFC 7591), so it is limited per requesting address: at most
 * this many registrations per window. Generous on purpose: claude.ai registers from Anthropic's
 * servers and Claude Code from behind the office NAT, so many colleagues share one address.
 */
export const REGISTRATION_RATE_LIMIT = 30;
export const REGISTRATION_RATE_WINDOW_SECONDS = 60 * 60;

/** Retention for the cleanup cron (/api/cron/oauth-cleanup). */
export const OAUTH_RETENTION = {
  /** Authorization codes, counted from expires_at (they live 10 minutes). */
  expiredCodesSeconds: 24 * 60 * 60,
  /**
   * Tokens, counted from expires_at, or from revoked_at for revoked ones. Rotated refresh tokens
   * count only from expires_at: their row is what detects a stolen refresh token being replayed.
   */
  endedTokensSeconds: 7 * 24 * 60 * 60,
  /** Clients that never got a grant (registration started, nobody clicked Allow). */
  unusedClientsSeconds: 30 * 24 * 60 * 60,
  /** The registering address is only needed for the rate limit window, then it is cleared. */
  registrationIpSeconds: 24 * 60 * 60,
} as const;

export const TOKEN_ENDPOINT_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;
export type TokenEndpointAuthMethod = (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number];

export const SUPPORTED_GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;

export function normalizeOrigin(origin: string) {
  return new URL(origin).origin;
}

export function oauthEndpoints(origin: string) {
  const base = normalizeOrigin(origin);
  return {
    issuer: base,
    resource: `${base}${MCP_RESOURCE_PATH}`,
    authorizationEndpoint: `${base}/oauth/authorize`,
    tokenEndpoint: `${base}/api/oauth/token`,
    registrationEndpoint: `${base}/api/oauth/register`,
    revocationEndpoint: `${base}/api/oauth/revoke`,
    resourceMetadataUrl: `${base}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`,
  };
}

/** RFC 9728 protected resource metadata for /api/mcp. */
export function protectedResourceMetadata(origin: string) {
  const urls = oauthEndpoints(origin);
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'BloomieVacation',
    resource_documentation: `${urls.issuer}/profile`,
  };
}

/** RFC 8414 authorization server metadata. */
export function authorizationServerMetadata(origin: string) {
  const urls = oauthEndpoints(origin);
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorizationEndpoint,
    token_endpoint: urls.tokenEndpoint,
    registration_endpoint: urls.registrationEndpoint,
    revocation_endpoint: urls.revocationEndpoint,
    scopes_supported: [OAUTH_SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: [...SUPPORTED_GRANT_TYPES],
    token_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    // Both registration methods of MCP 2026-07-28: Client ID Metadata Documents (preferred) and
    // dynamic client registration (deprecated there, kept because claude.ai registers that way today).
    client_id_metadata_document_supported: true,
    service_documentation: `${urls.issuer}/profile`,
  };
}

/**
 * Canonical form of a resource URI (RFC 8707 / MCP spec): absolute http(s), lowercase scheme and
 * host (URL does that), no fragment, no trailing slash. Returns null for anything else.
 */
export function canonicalResourceUri(value: string | null | undefined) {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}${url.search}`;
}

export function resourceMatches(candidate: string | null | undefined, expected: string) {
  const a = canonicalResourceUri(candidate);
  return a !== null && a === canonicalResourceUri(expected);
}

/** `WWW-Authenticate` for a 401 from /api/mcp, pointing clients at the resource metadata. */
export function mcpWwwAuthenticate(origin: string, error?: 'invalid_token') {
  const parts = [
    'realm="bloomievacation"',
    `resource_metadata="${oauthEndpoints(origin).resourceMetadataUrl}"`,
    `scope="${OAUTH_SCOPE}"`,
  ];
  if (error) parts.push(`error="${error}"`);
  return `Bearer ${parts.join(', ')}`;
}

/** The OAuth endpoints are not cookie-authenticated, so any origin may call them (MCP Inspector etc.). */
export const OAUTH_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};
