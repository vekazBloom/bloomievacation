import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authorizationErrorRedirect,
  authorizeQueryString,
  buildAuthorizationRedirect,
  readAuthorizeParams,
  validateAuthorizeRequest,
} from '../src/lib/oauth/authorize';
import { parseClientRegistration, redirectUriProblem, redirectTargetLabel } from '../src/lib/oauth/clients';
import {
  authorizationServerMetadata,
  canonicalResourceUri,
  mcpWwwAuthenticate,
  oauthEndpoints,
  protectedResourceMetadata,
  resourceMatches,
} from '../src/lib/oauth/config';
import { loginRedirectPath } from '../src/lib/oauth/consent';
import { originFromHeaders } from '../src/lib/oauth/origin';
import { parseBasicClientCredentials } from '../src/lib/oauth/service';
import type { OAuthClientRecord } from '../src/lib/oauth/store';
import {
  extractBearerValue,
  generateOAuthSecret,
  isValidS256Challenge,
  looksLikeOAuthAccessToken,
  OAUTH_ACCESS_TOKEN_PREFIX,
  s256,
  verifyPkceS256,
} from '../src/lib/oauth/tokens';
import { looksLikeApiToken, parseBearerToken } from '../src/lib/mcp/tokens';
import { isPublicPath } from '../src/lib/supabase/middleware-auth';

const ORIGIN = 'https://bloomievacation.vercel.app';
const RESOURCE = `${ORIGIN}/api/mcp`;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

function headers(values: Record<string, string>) {
  return { get: (name: string) => values[name.toLowerCase()] ?? null };
}

// --- discovery --------------------------------------------------------------------------------

test('protected resource metadata names the MCP endpoint and this origin as its authorization server', () => {
  const metadata = protectedResourceMetadata(ORIGIN);
  assert.equal(metadata.resource, RESOURCE);
  assert.deepEqual(metadata.authorization_servers, [ORIGIN]);
  assert.deepEqual(metadata.scopes_supported, ['mcp']);
  assert.deepEqual(metadata.bearer_methods_supported, ['header']);
});

test('authorization server metadata advertises code + PKCE S256 + DCR + iss', () => {
  const metadata = authorizationServerMetadata(`${ORIGIN}/`);
  assert.equal(metadata.issuer, ORIGIN);
  assert.equal(metadata.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(metadata.token_endpoint, `${ORIGIN}/api/oauth/token`);
  assert.equal(metadata.registration_endpoint, `${ORIGIN}/api/oauth/register`);
  assert.equal(metadata.revocation_endpoint, `${ORIGIN}/api/oauth/revoke`);
  assert.deepEqual(metadata.response_types_supported, ['code']);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.ok(metadata.token_endpoint_auth_methods_supported.includes('none'));
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.ok(!(metadata.scopes_supported as string[]).includes('offline_access'));
});

test('401 challenge points at the path-inserted resource metadata', () => {
  assert.equal(
    mcpWwwAuthenticate(ORIGIN),
    `Bearer realm="bloomievacation", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp", scope="mcp"`
  );
  assert.match(mcpWwwAuthenticate(ORIGIN, 'invalid_token'), /, error="invalid_token"$/);
  assert.equal(oauthEndpoints('http://localhost:3000').resource, 'http://localhost:3000/api/mcp');
});

test('canonical resource URIs ignore case of scheme/host, trailing slashes and fragments', () => {
  assert.equal(canonicalResourceUri('HTTPS://BloomieVacation.Vercel.App/api/mcp/'), RESOURCE);
  assert.equal(canonicalResourceUri(`${RESOURCE}#x`), RESOURCE);
  assert.equal(canonicalResourceUri('ftp://example.com/api/mcp'), null);
  assert.equal(canonicalResourceUri('not a url'), null);
  assert.equal(canonicalResourceUri(null), null);
  assert.ok(resourceMatches(`${RESOURCE}/`, RESOURCE));
  assert.ok(!resourceMatches('https://evil.example/api/mcp', RESOURCE));
  assert.ok(!resourceMatches(`${ORIGIN}/api/other`, RESOURCE));
  assert.ok(!resourceMatches('http://bloomievacation.vercel.app/api/mcp', RESOURCE));
});

test('originFromHeaders prefers the proxy headers and falls back safely', () => {
  assert.equal(originFromHeaders(headers({ host: 'localhost:3000' })), 'http://localhost:3000');
  assert.equal(
    originFromHeaders(headers({ host: 'internal:3000', 'x-forwarded-host': 'bloomievacation.vercel.app', 'x-forwarded-proto': 'https' })),
    ORIGIN
  );
  assert.equal(originFromHeaders(headers({ host: 'bloomievacation.vercel.app' })), ORIGIN);
  assert.equal(originFromHeaders(headers({ host: 'evil.com/"x' }), ORIGIN), ORIGIN);
  assert.equal(originFromHeaders(headers({}), 'http://localhost:3000'), 'http://localhost:3000');
});

test('middleware lets the consent page and discovery metadata through', () => {
  assert.equal(isPublicPath('/oauth/authorize'), true);
  assert.equal(isPublicPath('/.well-known/oauth-protected-resource/api/mcp'), true);
  assert.equal(isPublicPath('/.well-known/oauth-authorization-server'), true);
  assert.equal(isPublicPath('/dashboard'), false);
  assert.equal(isPublicPath('/oauthx'), false);
});

test('middleware matcher skips /.well-known but still covers pages', async () => {
  const { config } = await import('../src/middleware');
  const matcher = new RegExp(`^${config.matcher[0]}$`);
  assert.equal(matcher.test('/.well-known/oauth-protected-resource'), false);
  assert.equal(matcher.test('/.well-known/oauth-authorization-server'), false);
  assert.equal(matcher.test('/api/mcp'), false);
  assert.equal(matcher.test('/dashboard'), true);
  assert.equal(matcher.test('/oauth/authorize'), true);
});

// --- tokens and PKCE ----------------------------------------------------------------------------

test('OAuth access tokens are distinct from bv_ personal tokens', () => {
  const { value, hash } = generateOAuthSecret(OAUTH_ACCESS_TOKEN_PREFIX);
  assert.ok(looksLikeOAuthAccessToken(value), value);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(looksLikeApiToken(value), false);
  assert.equal(parseBearerToken(`Bearer ${value}`), null, 'bv_ parser must not accept OAuth tokens');
  assert.equal(looksLikeOAuthAccessToken('bv_' + 'a'.repeat(43)), false);
  assert.equal(extractBearerValue(`Bearer ${value}`), value);
  assert.equal(extractBearerValue('Basic abc'), null);
});

test('PKCE S256 verification (RFC 7636 appendix B vector)', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  assert.equal(s256(verifier), challenge);
  assert.ok(isValidS256Challenge(challenge));
  assert.ok(verifyPkceS256(verifier, challenge));
  assert.ok(!verifyPkceS256(verifier.replace('d', 'e'), challenge));
  assert.ok(!verifyPkceS256('short', challenge));
  assert.ok(!verifyPkceS256(undefined, challenge));
  assert.ok(!isValidS256Challenge('plain-challenge'));
});

test('Basic client credentials are form-decoded', () => {
  const header = `Basic ${Buffer.from('my%20client:s%3Acret').toString('base64')}`;
  assert.deepEqual(parseBasicClientCredentials(header), { clientId: 'my client', clientSecret: 's:cret' });
  assert.equal(parseBasicClientCredentials('Bearer x'), null);
  assert.equal(parseBasicClientCredentials(`Basic ${Buffer.from('nocolon').toString('base64')}`), null);
  assert.equal(parseBasicClientCredentials(null), null);
});

// --- client registration ------------------------------------------------------------------------

test('redirect URI rules', () => {
  assert.equal(redirectUriProblem(CLAUDE_CALLBACK), null);
  assert.equal(redirectUriProblem('http://localhost:6274/oauth/callback'), null);
  assert.equal(redirectUriProblem('http://127.0.0.1:33418/callback'), null);
  assert.equal(redirectUriProblem('http://[::1]:8080/cb'), null);
  assert.equal(redirectUriProblem('com.example.app:/oauth2redirect'), null);
  assert.match(redirectUriProblem('http://claude.ai/callback') ?? '', /localhost/);
  assert.match(redirectUriProblem('https://claude.ai/cb#frag') ?? '', /fragment/);
  assert.match(redirectUriProblem('javascript:alert(1)') ?? '', /forbidden/);
  assert.match(redirectUriProblem('data:text/html,hi') ?? '', /forbidden/);
  assert.match(redirectUriProblem('https://user:pw@claude.ai/cb') ?? '', /credentials/);
  assert.match(redirectUriProblem('/relative') ?? '', /absolute/);
  assert.ok(redirectUriProblem(42));
});

test('registration: claude.ai-style public client', () => {
  const parsed = parseClientRegistration({
    client_name: 'Claude',
    redirect_uris: [CLAUDE_CALLBACK],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.metadata.redirect_uris, [CLAUDE_CALLBACK]);
  assert.equal(parsed.metadata.token_endpoint_auth_method, 'none');
  assert.equal(parsed.metadata.client_name, 'Claude');
});

test('registration defaults: client_secret_basic and both grant types', () => {
  const parsed = parseClientRegistration({ redirect_uris: [CLAUDE_CALLBACK] });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.metadata.token_endpoint_auth_method, 'client_secret_basic');
  assert.deepEqual(parsed.metadata.grant_types, ['authorization_code', 'refresh_token']);
});

test('registration rejects bad metadata', () => {
  const cases: Array<[unknown, string]> = [
    [null, 'invalid_client_metadata'],
    [[], 'invalid_client_metadata'],
    [{}, 'invalid_redirect_uri'],
    [{ redirect_uris: [] }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['http://evil.example/cb'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) }, 'invalid_redirect_uri'],
    [{ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: 'private_key_jwt' }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_CALLBACK], grant_types: ['client_credentials'] }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_CALLBACK], grant_types: ['refresh_token'] }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_CALLBACK], response_types: ['token'] }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_CALLBACK], client_name: 'x'.repeat(201) }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_CALLBACK], client_uri: 'javascript:alert(1)' }, 'invalid_client_metadata'],
  ];
  for (const [body, error] of cases) {
    const parsed = parseClientRegistration(body);
    assert.equal(parsed.ok, false, JSON.stringify(body));
    if (!parsed.ok) assert.equal(parsed.error, error, JSON.stringify(body));
  }
});

test('redirectTargetLabel shows the host the browser will be sent to', () => {
  assert.equal(redirectTargetLabel(CLAUDE_CALLBACK), 'claude.ai');
  assert.equal(redirectTargetLabel('http://localhost:6274/cb'), 'localhost:6274');
});

// --- authorization request ----------------------------------------------------------------------

const client: OAuthClientRecord = {
  client_id: 'bvcl_test',
  client_secret_hash: null,
  client_name: 'Claude',
  client_uri: null,
  redirect_uris: [CLAUDE_CALLBACK],
  grant_types: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_method: 'none',
  software_id: null,
  software_version: null,
  registration_ip_hash: null,
  created_at: '2026-12-21T12:00:00.000Z',
};

const CHALLENGE = s256('a'.repeat(64));

function validParams(overrides: Record<string, string | undefined> = {}) {
  const query = new URLSearchParams();
  const values: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: CLAUDE_CALLBACK,
    state: 'xyz',
    scope: 'mcp',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) if (value !== undefined) query.set(key, value);
  return query;
}

function validate(query: URLSearchParams, c: OAuthClientRecord | null = client) {
  const { params, duplicate } = readAuthorizeParams(query);
  return validateAuthorizeRequest(params, duplicate, c, RESOURCE);
}

test('a well-formed authorization request validates', () => {
  const result = validate(validParams());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.request.redirectUri, CLAUDE_CALLBACK);
  assert.equal(result.request.state, 'xyz');
  assert.equal(result.request.scope, 'mcp');
  assert.equal(result.request.resource, RESOURCE);
  assert.equal(result.request.codeChallenge, CHALLENGE);
});

test('resource and redirect_uri may be omitted (single registered URI, default resource)', () => {
  const result = validate(validParams({ resource: undefined, redirect_uri: undefined, scope: undefined }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.request.resource, RESOURCE);
    assert.equal(result.request.redirectUri, CLAUDE_CALLBACK);
  }
});

test('untrusted client or redirect URI is shown, never redirected to', () => {
  for (const [query, c] of [
    [validParams({ client_id: undefined }), client],
    [validParams(), null],
    [validParams({ redirect_uri: 'https://evil.example/cb' }), client],
    [validParams({ redirect_uri: undefined }), { ...client, redirect_uris: [CLAUDE_CALLBACK, 'http://localhost:1/cb'] }],
  ] as const) {
    const result = validate(query, c);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.kind, 'show', query.toString());
  }
});

test('other problems are reported back to the client', () => {
  const cases: Array<[URLSearchParams, string]> = [
    [validParams({ response_type: 'token' }), 'unsupported_response_type'],
    [validParams({ code_challenge: undefined }), 'invalid_request'],
    [validParams({ code_challenge_method: 'plain' }), 'invalid_request'],
    [validParams({ code_challenge_method: undefined }), 'invalid_request'],
    [validParams({ code_challenge: 'too-short' }), 'invalid_request'],
    [validParams({ resource: 'https://other.example/api/mcp' }), 'invalid_target'],
  ];
  for (const [query, error] of cases) {
    const result = validate(query);
    assert.equal(result.ok, false, query.toString());
    if (!result.ok) {
      assert.equal(result.kind, 'redirect', query.toString());
      assert.equal(result.error, error, query.toString());
      if (result.kind === 'redirect') {
        assert.equal(result.redirectUri, CLAUDE_CALLBACK);
        assert.equal(result.state, 'xyz');
      }
    }
  }

  const duplicated = validParams();
  duplicated.append('state', 'again');
  const dup = validate(duplicated);
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.error, 'invalid_request');
});

test('readAuthorizeParams reads Next searchParams objects and flags arrays as duplicates', () => {
  const { params, duplicate } = readAuthorizeParams({ client_id: 'a', state: ['1', '2'], other: 'x' });
  assert.equal(params.client_id, 'a');
  assert.equal(params.state, '1');
  assert.equal(duplicate, 'state');
});

test('readAuthorizeParams reads posted forms', () => {
  const form = new FormData();
  form.set('client_id', 'a');
  form.set('decision', 'allow');
  form.append('state', 's');
  assert.deepEqual(readAuthorizeParams(form), { params: { client_id: 'a', state: 's' }, duplicate: null });
});

test('authorization redirects keep the client URI query and add iss', () => {
  assert.equal(
    buildAuthorizationRedirect('https://client.example/cb?x=1', { code: 'c', state: 's t', iss: ORIGIN, skip: null }),
    'https://client.example/cb?x=1&code=c&state=s+t&iss=https%3A%2F%2Fbloomievacation.vercel.app'
  );
  const error = new URL(
    authorizationErrorRedirect({ redirectUri: CLAUDE_CALLBACK, state: null, error: 'access_denied', description: 'no' }, ORIGIN)
  );
  assert.equal(error.searchParams.get('error'), 'access_denied');
  assert.equal(error.searchParams.get('iss'), ORIGIN);
  assert.equal(error.searchParams.has('state'), false);
});

test('the login round trip keeps the whole request, encoded so the login page accepts it', () => {
  const { params } = readAuthorizeParams(validParams());
  const path = loginRedirectPath(authorizeQueryString(params));
  const redirectTo = new URL(path, ORIGIN).searchParams.get('redirectTo') ?? '';
  assert.ok(redirectTo.startsWith('/oauth/authorize?'));
  assert.ok(!redirectTo.includes('://'), 'nested URLs stay percent-encoded (sanitizeInternalRedirectPath rejects "://")');
  const back = readAuthorizeParams(new URLSearchParams(redirectTo.split('?')[1]));
  assert.deepEqual(back.params, params);
});
