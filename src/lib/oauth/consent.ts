import {
  readAuthorizeParams,
  validateAuthorizeRequest,
  type AuthorizeParams,
  type AuthorizeValidation,
} from './authorize';
import { resolveClient, type ClientResolveOptions } from './cimd';
import { oauthEndpoints } from './config';
import type { OAuthClientRecord, OAuthStore } from './store';

/**
 * Reads and validates an authorization request against its client (page and POST share this).
 * A registered client comes from the store; a client_id URL is resolved through its Client ID
 * Metadata Document. When that document cannot be used, the error is shown, never redirected to
 * the client (draft CIMD §6.1), since its redirect URIs are exactly what could not be verified.
 */
export async function loadAuthorizeRequest(
  store: OAuthStore,
  source: Parameters<typeof readAuthorizeParams>[0],
  origin: string,
  clientOptions: ClientResolveOptions = {}
): Promise<{ params: AuthorizeParams; validation: AuthorizeValidation }> {
  const { params, duplicate } = readAuthorizeParams(source);
  let client: OAuthClientRecord | null = null;
  if (params.client_id) {
    const resolved = await resolveClient(store, params.client_id, { ownOrigin: origin, ...clientOptions });
    if (!resolved.ok && resolved.reason !== 'unknown') {
      const validation: AuthorizeValidation =
        resolved.reason === 'unavailable'
          ? {
              ok: false,
              kind: 'show',
              error: 'temporarily_unavailable',
              description: `Could not load this app's details: ${resolved.description} Try connecting again in a moment.`,
            }
          : {
              ok: false,
              kind: 'show',
              error: 'invalid_client',
              description: `This app's details could not be verified: ${resolved.description}`,
            };
      return { params, validation };
    }
    client = resolved.ok ? resolved.client : null;
  }
  return { params, validation: validateAuthorizeRequest(params, duplicate, client, oauthEndpoints(origin).resource) };
}

/** Where to send someone who is not signed in: the login page, then straight back here. */
export function loginRedirectPath(query: string) {
  return `/login?redirectTo=${encodeURIComponent(`/oauth/authorize?${query}`)}`;
}
