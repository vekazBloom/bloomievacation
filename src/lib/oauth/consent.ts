import {
  readAuthorizeParams,
  validateAuthorizeRequest,
  type AuthorizeParams,
  type AuthorizeValidation,
} from './authorize';
import { oauthEndpoints } from './config';
import type { OAuthStore } from './store';

/** Reads and validates an authorization request against the registered client (page and POST share this). */
export async function loadAuthorizeRequest(
  store: OAuthStore,
  source: Parameters<typeof readAuthorizeParams>[0],
  origin: string
): Promise<{ params: AuthorizeParams; validation: AuthorizeValidation }> {
  const { params, duplicate } = readAuthorizeParams(source);
  const client = params.client_id ? await store.getClient(params.client_id) : null;
  return { params, validation: validateAuthorizeRequest(params, duplicate, client, oauthEndpoints(origin).resource) };
}

/** Where to send someone who is not signed in: the login page, then straight back here. */
export function loginRedirectPath(query: string) {
  return `/login?redirectTo=${encodeURIComponent(`/oauth/authorize?${query}`)}`;
}
