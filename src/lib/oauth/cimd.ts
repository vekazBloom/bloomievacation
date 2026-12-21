/**
 * Client ID Metadata Documents (MCP 2026-07-28 client registration; draft-ietf-oauth-client-id-
 * metadata-document): a client whose client_id is an https URL publishes its metadata at that URL,
 * and this server fetches it instead of the client registering first. Dynamically registered
 * clients (`bvcl_…` ids, RFC 7591) keep working unchanged; their ids never start with https://.
 *
 * Fetched clients are stored in oauth_clients like registered ones, so grants and tokens can
 * reference them, together with how long the fetched metadata may be used before it is fetched again.
 */
import { MAX_REDIRECT_URIS, redirectUriProblem, type ClientMetadata } from './clients';
import { SUPPORTED_GRANT_TYPES } from './config';
import {
  fetchMetadataDocument,
  MetadataFetchError,
  type MetadataFetch,
  type MetadataHttpResponse,
} from './cimd-fetch';
import type { OAuthClientRecord, OAuthStore } from './store';

/** Recommended maximum by the draft (§10.11): the server reads at most this much. */
export const CIMD_MAX_BYTES = 5 * 1024;
export const CIMD_TIMEOUT_MS = 5_000;
export const CIMD_MAX_URL_LENGTH = 2000;
/**
 * How long fetched metadata is used (draft §6.2): the response's cache headers within these bounds.
 * The minimum also applies to `no-cache` / `no-store`, so a client cannot make us fetch on every request.
 */
export const CIMD_CACHE_SECONDS = { min: 60, default: 10 * 60, max: 24 * 60 * 60 };

const MAX_NAME_LENGTH = 200;
const MAX_URI_LENGTH = 2000;

/** Token endpoint authentication with a shared secret, which a public document cannot have. */
const SHARED_SECRET_METHODS = new Set(['client_secret_post', 'client_secret_basic', 'client_secret_jwt']);

export type ClientIdMetadata = ClientMetadata & { token_endpoint_auth_method: 'none' };

/** Any `scheme://` client_id is treated as a metadata document URL (and must then be a valid https one). */
export function isClientIdMetadataUrl(clientId: string | null | undefined): clientId is string {
  return typeof clientId === 'string' && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(clientId);
}

function hasDotSegment(rawPath: string) {
  return rawPath
    .split('/')
    .some((segment) => ['.', '..', '%2e', '%2e%2e', '.%2e', '%2e.'].includes(segment.toLowerCase()));
}

/**
 * The client_id URL rules of the draft (§3) plus our own policy. Returns null when the URL is
 * acceptable, otherwise what is wrong with it ("must use https", …).
 * - https, a path other than "/", no dot segments, no fragment, no credentials (draft);
 * - printable ASCII only, so what we fetch is exactly what was sent (the client normalizes, we don't);
 * - only the default port, and never this server's own origin (token confusion, draft §10.1).
 */
export function clientIdUrlProblem(clientId: string, ownOrigin?: string): string | null {
  if (clientId.length > CIMD_MAX_URL_LENGTH) return 'is too long';
  if (!/^[\x21-\x7e]+$/.test(clientId) || clientId.includes('\\')) return 'must be printable ASCII without spaces';
  if (!clientId.startsWith('https://')) return 'must use the https scheme';
  if (clientId.includes('#')) return 'must not contain a fragment';

  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return 'is not a valid URL';
  }
  const authorityAndPath = clientId.slice('https://'.length);
  const authority = authorityAndPath.split(/[/?]/, 1)[0];
  if (authority.includes('@') || url.username || url.password) return 'must not contain credentials';
  if (!url.hostname) return 'needs a host';
  if (url.port) return 'must use the default https port';

  const rawPath = authorityAndPath.slice(authority.length).split('?', 1)[0];
  if (!rawPath || rawPath === '/') return 'must have a path (for example /oauth/client-metadata.json)';
  if (hasDotSegment(rawPath)) return 'must not contain . or .. path segments';

  if (ownOrigin && url.origin === new URL(ownOrigin).origin) return 'must not be on this server';
  return null;
}

// ---------------------------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------------------------

export type DocumentProblem = { ok: false; description: string; mismatch?: boolean };

function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : null;
}

function optionalText(value: unknown, max: number) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function informativeHttpUrl(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > MAX_URI_LENGTH) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Validates a fetched document against the URL it came from. Required (MCP 2026-07-28): client_id
 * equal to the URL by simple string comparison, client_name, redirect_uris. Refused (draft §4.1,
 * §5): client secrets, shared-secret authentication, jwks together with jwks_uri, and anything this
 * server cannot serve (it supports only public clients, `none`). Informative fields that are
 * malformed are dropped rather than refused.
 */
export function parseClientMetadataDocument(
  document: unknown,
  clientId: string
): { ok: true; metadata: ClientIdMetadata } | DocumentProblem {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return { ok: false, description: 'The document is not a JSON object.' };
  }
  const doc = document as Record<string, unknown>;

  if (doc.client_id !== clientId) {
    return { ok: false, mismatch: true, description: 'The document\'s client_id does not match its URL.' };
  }
  if ('client_secret' in doc || 'client_secret_expires_at' in doc) {
    return { ok: false, description: 'The document must not contain a client secret.' };
  }

  const redirectUris = stringArray(doc.redirect_uris);
  if (!redirectUris || redirectUris.length === 0) {
    return { ok: false, description: 'The document needs a non-empty redirect_uris array.' };
  }
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    return { ok: false, description: `The document may list at most ${MAX_REDIRECT_URIS} redirect_uris.` };
  }
  for (const uri of redirectUris) {
    const problem = redirectUriProblem(uri);
    if (problem) return { ok: false, description: `Redirect URI ${uri} ${problem}.` };
  }

  const clientName = optionalText(doc.client_name, MAX_NAME_LENGTH);
  if (!clientName) return { ok: false, description: 'The document needs a client_name.' };

  const plural = doc.token_endpoint_auth_methods_supported;
  const singular = doc.token_endpoint_auth_method;
  const pluralList = plural === undefined ? undefined : stringArray(plural);
  if (pluralList === null) {
    return { ok: false, description: 'token_endpoint_auth_methods_supported must be an array of strings.' };
  }
  if (singular !== undefined && typeof singular !== 'string') {
    return { ok: false, description: 'token_endpoint_auth_method must be a string.' };
  }
  if (pluralList && typeof singular === 'string' && !pluralList.includes(singular)) {
    return { ok: false, description: 'token_endpoint_auth_method is not in token_endpoint_auth_methods_supported.' };
  }
  // Neither field means `none` (draft §5), not RFC 7591's client_secret_basic.
  const methods = pluralList ?? (typeof singular === 'string' ? [singular] : ['none']);
  if (methods.some((method) => SHARED_SECRET_METHODS.has(method))) {
    return { ok: false, description: 'A metadata document cannot use client secret authentication.' };
  }
  if (!methods.includes('none')) {
    return {
      ok: false,
      description: 'This server accepts metadata-document clients only as public clients (token_endpoint_auth_method "none").',
    };
  }
  if (doc.jwks !== undefined && doc.jwks_uri !== undefined) {
    return { ok: false, description: 'The document must not contain both jwks and jwks_uri.' };
  }

  const grantTypes = doc.grant_types === undefined ? ['authorization_code'] : stringArray(doc.grant_types);
  if (!grantTypes) return { ok: false, description: 'grant_types must be an array of strings.' };
  const supportedGrants = grantTypes.filter((g) => (SUPPORTED_GRANT_TYPES as readonly string[]).includes(g));
  if (!supportedGrants.includes('authorization_code')) {
    return { ok: false, description: 'grant_types must include authorization_code.' };
  }
  const responseTypes = doc.response_types === undefined ? ['code'] : stringArray(doc.response_types);
  if (!responseTypes || !responseTypes.includes('code')) {
    return { ok: false, description: 'response_types must include "code".' };
  }

  return {
    ok: true,
    metadata: {
      client_name: clientName,
      client_uri: informativeHttpUrl(doc.client_uri),
      redirect_uris: Array.from(new Set(redirectUris)),
      grant_types: Array.from(new Set(supportedGrants)),
      token_endpoint_auth_method: 'none',
      software_id: optionalText(doc.software_id, MAX_NAME_LENGTH),
      software_version: optionalText(doc.software_version, MAX_NAME_LENGTH),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Cache lifetime (RFC 9111, as a private cache)
// ---------------------------------------------------------------------------------------------

function cacheControlDirectives(value: string | undefined) {
  const directives = new Map<string, string | true>();
  for (const part of (value ?? '').split(',')) {
    const [rawName, ...rest] = part.split('=');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    const raw = rest.join('=').trim().replace(/^"(.*)"$/, '$1');
    directives.set(name, rest.length ? raw : true);
  }
  return directives;
}

/** Seconds the fetched document may be used, from Cache-Control / Age / Expires, clamped. */
export function metadataCacheSeconds(headers: Record<string, string>, bounds = CIMD_CACHE_SECONDS) {
  const clamp = (seconds: number) => Math.min(bounds.max, Math.max(bounds.min, Math.floor(seconds)));
  const directives = cacheControlDirectives(headers['cache-control']);
  if (directives.has('no-store') || directives.has('no-cache')) return bounds.min;

  const maxAge = directives.get('max-age');
  if (typeof maxAge === 'string' && /^\d+$/.test(maxAge)) {
    const age = /^\d+$/.test(headers.age ?? '') ? Number(headers.age) : 0;
    return clamp(Number(maxAge) - age);
  }
  if (headers.expires !== undefined) {
    const expires = Date.parse(headers.expires);
    const date = Date.parse(headers.date ?? '');
    // An invalid Expires (such as "0") means already expired.
    if (Number.isNaN(expires) || Number.isNaN(date)) return bounds.min;
    return clamp((expires - date) / 1000);
  }
  return clamp(bounds.default);
}

// ---------------------------------------------------------------------------------------------
// Fetch + validate
// ---------------------------------------------------------------------------------------------

export type MetadataFetchOutcome =
  | { ok: true; metadata: ClientIdMetadata; cacheSeconds: number }
  /**
   * transient: the document could not be retrieved (network, timeout, 5xx, 429): try again later.
   * Otherwise it was retrieved and refused (draft §6.1 "terminal"). mismatch: its client_id was wrong.
   */
  | { ok: false; transient: boolean; mismatch: boolean; description: string };

function isJsonMediaType(contentType: string | undefined) {
  const type = (contentType ?? '').split(';', 1)[0].trim().toLowerCase();
  return type === 'application/json' || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(type);
}

function describeResponseProblem(response: MetadataHttpResponse): { transient: boolean; description: string } | null {
  const { status } = response;
  if (status === 200) {
    return isJsonMediaType(response.headers['content-type'])
      ? null
      : { transient: false, description: 'The document is not served as application/json.' };
  }
  if (status >= 300 && status < 400) {
    return { transient: false, description: `The document URL redirects (HTTP ${status}); redirects are not followed.` };
  }
  if (status === 429 || status >= 500) {
    return { transient: true, description: `The app's server answered HTTP ${status}.` };
  }
  return { transient: false, description: `The document could not be loaded (HTTP ${status}).` };
}

export async function fetchClientMetadata(clientId: string, fetchImpl: MetadataFetch): Promise<MetadataFetchOutcome> {
  let response: MetadataHttpResponse;
  try {
    response = await fetchImpl(new URL(clientId), { maxBytes: CIMD_MAX_BYTES, timeoutMs: CIMD_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof MetadataFetchError) {
      const transient = error.kind === 'network' || error.kind === 'timeout';
      const description =
        error.kind === 'timeout'
          ? 'The document did not load in time.'
          : error.kind === 'too_large'
            ? `The document is larger than ${CIMD_MAX_BYTES} bytes.`
            : error.kind === 'blocked_address'
              ? 'The document URL points to an address this server does not fetch from.'
              : 'The document could not be reached.';
      return { ok: false, transient, mismatch: false, description };
    }
    return { ok: false, transient: true, mismatch: false, description: 'The document could not be reached.' };
  }

  const problem = describeResponseProblem(response);
  if (problem) return { ok: false, mismatch: false, ...problem };
  if (Buffer.byteLength(response.body, 'utf8') > CIMD_MAX_BYTES) {
    return { ok: false, transient: false, mismatch: false, description: `The document is larger than ${CIMD_MAX_BYTES} bytes.` };
  }

  let document: unknown;
  try {
    document = JSON.parse(response.body);
  } catch {
    return { ok: false, transient: false, mismatch: false, description: 'The document is not valid JSON.' };
  }
  const parsed = parseClientMetadataDocument(document, clientId);
  if (!parsed.ok) return { ok: false, transient: false, mismatch: parsed.mismatch === true, description: parsed.description };
  return { ok: true, metadata: parsed.metadata, cacheSeconds: metadataCacheSeconds(response.headers) };
}

// ---------------------------------------------------------------------------------------------
// Resolving a client_id to a client, for the authorization, token and revocation endpoints
// ---------------------------------------------------------------------------------------------

export type ClientResolution =
  | { ok: true; client: OAuthClientRecord }
  /**
   * unknown: no such client (an unregistered id, or an unknown URL where fetching is not allowed);
   * invalid: the client_id URL or its document was refused; unavailable: try again later.
   */
  | { ok: false; reason: 'unknown' | 'invalid' | 'unavailable'; description: string };

export type ClientResolveOptions = {
  fetchMetadata?: MetadataFetch;
  now?: Date;
  /** This server's origin: client_id URLs on it are refused. */
  ownOrigin?: string;
  /**
   * Never fetch a client_id URL that is not stored yet. The token and revocation endpoints use
   * this: a client there must have been through the authorization endpoint, which stored it, and
   * an anonymous POST must not make this server fetch arbitrary URLs.
   */
  knownOnly?: boolean;
};

function isFresh(client: OAuthClientRecord, now: Date) {
  return client.metadata_expires_at !== null && new Date(client.metadata_expires_at).getTime() > now.getTime();
}

/**
 * Registered clients come straight from the store. A client_id URL is served from the stored copy
 * while its cache lifetime lasts, and fetched again after that:
 * - on success the stored copy is replaced (redirect URIs, name… may have changed);
 * - on a transient failure the last good copy keeps being used (draft §6.1), or the request fails
 *   as unavailable when there is none;
 * - when the document is refused the request fails; if its client_id no longer matches, every
 *   grant of that client is revoked (draft §6.1: the identity is no longer what the user approved).
 */
export async function resolveClient(
  store: OAuthStore,
  clientId: string,
  options: ClientResolveOptions = {}
): Promise<ClientResolution> {
  if (!isClientIdMetadataUrl(clientId)) {
    const client = await store.getClient(clientId);
    return client ? { ok: true, client } : { ok: false, reason: 'unknown', description: 'This app is not registered.' };
  }

  const urlProblem = clientIdUrlProblem(clientId, options.ownOrigin);
  if (urlProblem) return { ok: false, reason: 'invalid', description: `The client_id URL ${urlProblem}.` };

  const now = options.now ?? new Date();
  const stored = await store.getClient(clientId);
  if (stored && stored.registration_type !== 'metadata_document') {
    return { ok: false, reason: 'invalid', description: 'This client_id is not a metadata document client.' };
  }
  if (!stored && options.knownOnly) {
    return { ok: false, reason: 'unknown', description: 'This app has not signed in here before.' };
  }
  if (stored && isFresh(stored, now)) return { ok: true, client: stored };

  const outcome = await fetchClientMetadata(clientId, options.fetchMetadata ?? fetchMetadataDocument);
  if (outcome.ok) {
    const record: OAuthClientRecord = {
      client_id: clientId,
      client_secret_hash: null,
      ...outcome.metadata,
      registration_type: 'metadata_document',
      metadata_fetched_at: now.toISOString(),
      metadata_expires_at: new Date(now.getTime() + outcome.cacheSeconds * 1000).toISOString(),
      registration_ip_hash: null,
      created_at: stored?.created_at ?? now.toISOString(),
    };
    await store.upsertMetadataDocumentClient(record);
    return { ok: true, client: record };
  }

  if (outcome.transient) {
    if (stored) {
      console.warn('[oauth] client metadata refresh failed, using the stored copy', clientId, outcome.description);
      return { ok: true, client: stored };
    }
    return { ok: false, reason: 'unavailable', description: outcome.description };
  }

  if (stored && outcome.mismatch) await store.revokeClientGrants(clientId, now.toISOString());
  return { ok: false, reason: 'invalid', description: outcome.description };
}
