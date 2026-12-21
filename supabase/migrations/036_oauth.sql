-- OAuth 2.1 for the MCP endpoint (/api/mcp), so the server can be added as a custom connector in
-- claude.ai / Claude Desktop and people sign in with their BloomieVacation account instead of
-- pasting a personal bv_ token (those keep working; see 035_api_tokens.sql).
--
-- Client secrets, authorization codes, access and refresh tokens are stored only as SHA-256 hashes.
-- No RLS policies on purpose: these tables are read and written only through the service role
-- (src/lib/oauth/supabase-store.ts).

-- Clients registered through dynamic client registration (RFC 7591), e.g. claude.ai.
CREATE TABLE IF NOT EXISTS public.oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT CHECK (client_name IS NULL OR char_length(client_name) <= 200),
  client_uri TEXT CHECK (client_uri IS NULL OR char_length(client_uri) <= 2000),
  redirect_uris TEXT[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  grant_types TEXT[] NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL
    CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  software_id TEXT,
  software_version TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One user's consent to one client. Revoking a grant revokes every token issued under it.
CREATE TABLE IF NOT EXISTS public.oauth_grants (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  client_id TEXT NOT NULL REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS oauth_grants_user_id_idx ON public.oauth_grants (user_id);
CREATE INDEX IF NOT EXISTS oauth_grants_client_id_idx ON public.oauth_grants (client_id);

-- Single-use authorization codes (10 minutes), bound to the PKCE challenge and redirect URI.
CREATE TABLE IF NOT EXISTS public.oauth_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  grant_id UUID NOT NULL REFERENCES public.oauth_grants(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS oauth_authorization_codes_grant_id_idx ON public.oauth_authorization_codes (grant_id);

-- Access tokens (1 hour) and rotating refresh tokens (30 days, sliding).
CREATE TABLE IF NOT EXISTS public.oauth_tokens (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  grant_id UUID NOT NULL REFERENCES public.oauth_grants(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by UUID
);

CREATE INDEX IF NOT EXISTS oauth_tokens_grant_id_idx ON public.oauth_tokens (grant_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_user_id_idx ON public.oauth_tokens (user_id);

ALTER TABLE public.oauth_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_authorization_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_tokens ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.oauth_clients IS
  'OAuth clients of the MCP endpoint (dynamic client registration). Service role only.';
COMMENT ON TABLE public.oauth_grants IS
  'A user''s consent to an OAuth client; revoking it revokes all its tokens. Service role only.';
COMMENT ON TABLE public.oauth_authorization_codes IS
  'Single-use OAuth authorization codes (hashed). Service role only.';
COMMENT ON TABLE public.oauth_tokens IS
  'OAuth access and refresh tokens for /api/mcp (hashed). Service role only.';
