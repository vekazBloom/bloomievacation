import {
  SUPPORTED_GRANT_TYPES,
  TOKEN_ENDPOINT_AUTH_METHODS,
  type TokenEndpointAuthMethod,
} from './config';

export const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_NAME_LENGTH = 200;

/** Schemes that must never receive an authorization code. */
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'about:', 'blob:', 'ftp:', 'ws:', 'wss:']);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type ClientMetadata = {
  client_name: string | null;
  client_uri: string | null;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: TokenEndpointAuthMethod;
  software_id: string | null;
  software_version: string | null;
};

export type RegistrationError = {
  error: 'invalid_redirect_uri' | 'invalid_client_metadata';
  error_description: string;
};

/**
 * Redirect URIs are compared exactly later, so here we only refuse what is never safe:
 * - https anywhere (claude.ai uses https://claude.ai/api/mcp/auth_callback);
 * - http only on loopback, for local tools (RFC 8252 §7.3);
 * - private-use schemes of native apps (RFC 8252 §7.1), except dangerous ones.
 * No fragments, no credentials in the URI.
 */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri) return 'must be a non-empty string';
  if (uri.length > MAX_URI_LENGTH) return 'is too long';
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'is not an absolute URI';
  }
  if (url.hash || uri.includes('#')) return 'must not contain a fragment';
  if (url.username || url.password) return 'must not contain credentials';
  const scheme = url.protocol;
  if (FORBIDDEN_SCHEMES.has(scheme)) return `uses a forbidden scheme (${scheme})`;
  if (scheme === 'https:') return url.hostname ? null : 'needs a host';
  if (scheme === 'http:') {
    return LOOPBACK_HOSTS.has(url.hostname) ? null : 'may use http only on localhost, 127.0.0.1 or [::1]';
  }
  // Private-use scheme, e.g. com.example.app:/callback or cursor://...
  return /^[a-z][a-z0-9+.-]*:$/.test(scheme) ? null : 'has an invalid scheme';
}

function optionalString(value: unknown, field: string, max = MAX_NAME_LENGTH): string | null | RegistrationError {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    return { error: 'invalid_client_metadata', error_description: `${field} must be a string.` };
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    return { error: 'invalid_client_metadata', error_description: `${field} is too long.` };
  }
  return trimmed || null;
}

function isError(value: unknown): value is RegistrationError {
  return typeof value === 'object' && value !== null && 'error' in value;
}

/**
 * Validates an RFC 7591 registration request. Where the RFC lets the server pick, we pick what
 * makes MCP clients work: grant_types defaults to authorization_code + refresh_token.
 */
export function parseClientRegistration(
  body: unknown
): { ok: true; metadata: ClientMetadata } | ({ ok: false } & RegistrationError) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'invalid_client_metadata', error_description: 'Body must be a JSON object.' };
  }
  const input = body as Record<string, unknown>;

  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) {
    return { ok: false, error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array.' };
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      error_description: `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`,
    };
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) {
      return { ok: false, error: 'invalid_redirect_uri', error_description: `Redirect URI ${String(uri)} ${problem}.` };
    }
  }

  const authMethod = input.token_endpoint_auth_method ?? 'client_secret_basic';
  if (!(TOKEN_ENDPOINT_AUTH_METHODS as readonly unknown[]).includes(authMethod)) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      error_description: `token_endpoint_auth_method must be one of ${TOKEN_ENDPOINT_AUTH_METHODS.join(', ')}.`,
    };
  }

  let grantTypes: string[] = [...SUPPORTED_GRANT_TYPES];
  if (input.grant_types !== undefined) {
    if (!Array.isArray(input.grant_types) || input.grant_types.some((g) => typeof g !== 'string')) {
      return { ok: false, error: 'invalid_client_metadata', error_description: 'grant_types must be an array of strings.' };
    }
    const unsupported = input.grant_types.filter((g) => !(SUPPORTED_GRANT_TYPES as readonly string[]).includes(g));
    if (unsupported.length > 0) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        error_description: `Unsupported grant_types: ${unsupported.join(', ')}.`,
      };
    }
    if (!input.grant_types.includes('authorization_code')) {
      return { ok: false, error: 'invalid_client_metadata', error_description: 'grant_types must include authorization_code.' };
    }
    grantTypes = Array.from(new Set(input.grant_types as string[]));
  }

  if (input.response_types !== undefined) {
    if (!Array.isArray(input.response_types) || input.response_types.some((r) => r !== 'code')) {
      return { ok: false, error: 'invalid_client_metadata', error_description: 'Only the "code" response type is supported.' };
    }
  }

  const clientName = optionalString(input.client_name, 'client_name');
  if (isError(clientName)) return { ok: false, ...clientName };
  const clientUri = optionalString(input.client_uri, 'client_uri', MAX_URI_LENGTH);
  if (isError(clientUri)) return { ok: false, ...clientUri };
  if (clientUri) {
    try {
      const parsed = new URL(clientUri);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('scheme');
    } catch {
      return { ok: false, error: 'invalid_client_metadata', error_description: 'client_uri must be an http(s) URL.' };
    }
  }
  const softwareId = optionalString(input.software_id, 'software_id');
  if (isError(softwareId)) return { ok: false, ...softwareId };
  const softwareVersion = optionalString(input.software_version, 'software_version');
  if (isError(softwareVersion)) return { ok: false, ...softwareVersion };

  return {
    ok: true,
    metadata: {
      client_name: clientName,
      client_uri: clientUri,
      redirect_uris: Array.from(new Set(uris as string[])),
      grant_types: grantTypes,
      token_endpoint_auth_method: authMethod as TokenEndpointAuthMethod,
      software_id: softwareId,
      software_version: softwareVersion,
    },
  };
}

const LOOPBACK_PORT_RE = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?(?=[/?]|$)/;

/** The URI without its port when it is an http loopback URI, else null. */
function withoutLoopbackPort(uri: string) {
  const match = LOOPBACK_PORT_RE.exec(uri);
  return match ? match[1] + uri.slice(match[0].length) : null;
}

/**
 * Exact string match against the registered redirect URIs, except that http loopback URIs may use
 * any port (RFC 8252 §7.3, OAuth 2.1 §8.4.2): native clients listen on a port chosen at run time.
 */
export function redirectUriMatches(registered: readonly string[], requested: string) {
  if (registered.includes(requested)) return true;
  const portless = withoutLoopbackPort(requested);
  if (portless === null || redirectUriProblem(requested)) return false;
  return registered.some((uri) => withoutLoopbackPort(uri) === portless);
}

/** True when the browser would be sent to this computer (localhost / 127.0.0.1 / [::1]). */
export function isLoopbackRedirectUri(uri: string) {
  try {
    return LOOPBACK_HOSTS.has(new URL(uri).hostname);
  } catch {
    return false;
  }
}

/** Short, human description of where the browser goes after consent ("claude.ai"). */
export function redirectTargetLabel(uri: string) {
  try {
    const url = new URL(uri);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.host;
    return `${url.protocol}//${url.host}`.replace(/\/\/$/, '');
  } catch {
    return uri;
  }
}
