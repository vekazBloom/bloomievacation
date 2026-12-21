import { redirectUriMatches } from './clients';
import { canonicalResourceUri, OAUTH_SCOPE, resourceMatches } from './config';
import { isValidS256Challenge } from './tokens';
import type { OAuthClientRecord } from './store';

export const AUTHORIZE_PARAM_NAMES = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'scope',
  'code_challenge',
  'code_challenge_method',
  'resource',
] as const;

export type AuthorizeParamName = (typeof AUTHORIZE_PARAM_NAMES)[number];
export type AuthorizeParams = Partial<Record<AuthorizeParamName, string>>;

const MAX_PARAM_LENGTH = 4096;

/**
 * Reads the authorization request from a query string, a form or Next's `searchParams`.
 * A parameter sent twice is an error (RFC 6749 §3.1); we report it through `duplicate`.
 */
type MultiValueSource = { getAll(name: string): unknown[] };

function isMultiValueSource(source: unknown): source is MultiValueSource {
  // Duck-typed: FormData from a route handler need not be the same class as the global one.
  return typeof (source as MultiValueSource | null)?.getAll === 'function';
}

export function readAuthorizeParams(
  source: URLSearchParams | FormData | MultiValueSource | Record<string, string | string[] | undefined>
): { params: AuthorizeParams; duplicate: AuthorizeParamName | null } {
  const params: AuthorizeParams = {};
  let duplicate: AuthorizeParamName | null = null;
  for (const name of AUTHORIZE_PARAM_NAMES) {
    let values: unknown[];
    if (isMultiValueSource(source)) {
      values = source.getAll(name);
    } else {
      const raw = (source as Record<string, string | string[] | undefined>)[name];
      values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    }
    if (values.length > 1) duplicate = duplicate ?? name;
    const value = values[0];
    if (typeof value === 'string' && value !== '') params[name] = value.slice(0, MAX_PARAM_LENGTH);
  }
  return { params, duplicate };
}

/** The validated request, as it is shown on the consent page and posted back. */
export type ValidatedAuthorizeRequest = {
  client: OAuthClientRecord;
  redirectUri: string;
  state: string | null;
  scope: string;
  codeChallenge: string;
  resource: string;
};

export type AuthorizeValidation =
  | { ok: true; request: ValidatedAuthorizeRequest }
  /** Client or redirect URI cannot be trusted: show the error, never redirect (RFC 6749 §4.1.2.1). */
  | { ok: false; kind: 'show'; error: string; description: string }
  /** Report the error back to the client at its redirect URI. */
  | { ok: false; kind: 'redirect'; redirectUri: string; state: string | null; error: string; description: string };

export function validateAuthorizeRequest(
  params: AuthorizeParams,
  duplicate: AuthorizeParamName | null,
  client: OAuthClientRecord | null,
  expectedResource: string
): AuthorizeValidation {
  if (!params.client_id) {
    return { ok: false, kind: 'show', error: 'invalid_request', description: 'The request has no client_id.' };
  }
  if (!client) {
    return {
      ok: false,
      kind: 'show',
      error: 'invalid_client',
      description: 'This app is not registered with BloomieVacation. Remove the connector and add it again.',
    };
  }

  let redirectUri: string;
  if (params.redirect_uri) {
    if (!redirectUriMatches(client.redirect_uris, params.redirect_uri)) {
      return {
        ok: false,
        kind: 'show',
        error: 'invalid_request',
        description: 'The redirect URI does not match any URI this app registered.',
      };
    }
    redirectUri = params.redirect_uri;
  } else if (client.redirect_uris.length === 1) {
    redirectUri = client.redirect_uris[0];
  } else {
    return { ok: false, kind: 'show', error: 'invalid_request', description: 'The request has no redirect_uri.' };
  }
  if (duplicate === 'client_id' || duplicate === 'redirect_uri') {
    return { ok: false, kind: 'show', error: 'invalid_request', description: `${duplicate} was sent more than once.` };
  }

  const state = params.state ?? null;
  const fail = (error: string, description: string): AuthorizeValidation => ({
    ok: false,
    kind: 'redirect',
    redirectUri,
    state,
    error,
    description,
  });

  if (duplicate) return fail('invalid_request', `${duplicate} was sent more than once.`);
  if (params.response_type !== 'code') {
    return fail('unsupported_response_type', 'Only response_type=code is supported.');
  }
  if (!client.grant_types.includes('authorization_code')) {
    return fail('unauthorized_client', 'This client may not use the authorization code grant.');
  }
  if (!params.code_challenge) return fail('invalid_request', 'PKCE is required: send code_challenge.');
  if (params.code_challenge_method !== 'S256') {
    return fail('invalid_request', 'code_challenge_method must be S256.');
  }
  if (!isValidS256Challenge(params.code_challenge)) {
    return fail('invalid_request', 'code_challenge is not a valid S256 challenge.');
  }

  let resource = canonicalResourceUri(expectedResource) as string;
  if (params.resource) {
    if (!resourceMatches(params.resource, expectedResource)) {
      return fail('invalid_target', `This server only issues tokens for ${resource}.`);
    }
    resource = canonicalResourceUri(params.resource) as string;
  }

  // There is one scope; whatever the client asks for, it gets `mcp` and the token response says so.
  return {
    ok: true,
    request: {
      client,
      redirectUri,
      state,
      scope: OAUTH_SCOPE,
      codeChallenge: params.code_challenge,
      resource,
    },
  };
}

/** Adds response parameters to the client's redirect URI, keeping any query it already has. */
export function buildAuthorizationRedirect(redirectUri: string, values: Record<string, string | null | undefined>) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

export function authorizationErrorRedirect(
  failure: { redirectUri: string; state: string | null; error: string; description: string },
  issuer: string
) {
  return buildAuthorizationRedirect(failure.redirectUri, {
    error: failure.error,
    error_description: failure.description,
    state: failure.state,
    iss: issuer,
  });
}

/** The query string that reproduces a validated request (used for the login round trip). */
export function authorizeQueryString(params: AuthorizeParams) {
  const query = new URLSearchParams();
  for (const name of AUTHORIZE_PARAM_NAMES) {
    const value = params[name];
    if (value) query.set(name, value);
  }
  return query.toString();
}
