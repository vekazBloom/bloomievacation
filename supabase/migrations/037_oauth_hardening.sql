-- Hardening for the OAuth server of /api/mcp (036_oauth.sql):
-- 1. a per-address rate limit on dynamic client registration (POST /api/oauth/register);
-- 2. oauth_purge_expired(), called daily by /api/cron/oauth-cleanup.
--
-- Run this before deploying the code that uses it: registration writes registration_ip_hash.
-- Both changes are additive, so the code already deployed keeps working once this has run.

-- 1. Rate limit. The limit counts recent rows of oauth_clients per registering address, so it needs
-- that address. Only a SHA-256 hash is stored (src/lib/oauth/rate-limit.ts), and the cleanup clears
-- it after a day: the limit window is one hour.
ALTER TABLE public.oauth_clients ADD COLUMN IF NOT EXISTS registration_ip_hash TEXT;

CREATE INDEX IF NOT EXISTS oauth_clients_registration_ip_idx
  ON public.oauth_clients (registration_ip_hash, created_at)
  WHERE registration_ip_hash IS NOT NULL;

COMMENT ON COLUMN public.oauth_clients.registration_ip_hash IS
  'SHA-256 of the address that registered the client, for the registration rate limit. Cleared after a day.';

-- 2. Cleanup, in one transaction. Everything strictly before each cutoff:
--   - authorization codes whose expires_at is before p_codes_expired_before;
--   - tokens whose expires_at is before p_tokens_ended_before, and tokens revoked before it, except
--     rotated refresh tokens (replaced_by set): those stay until they expire, because presenting a
--     rotated refresh token again is how a stolen one is detected (it revokes the whole grant);
--   - clients created before p_unused_clients_created_before that never got a grant;
--   - registration_ip_hash on clients created before p_registration_ips_before.
-- Grants are kept: they are small, and deleting them would make their clients look unused.
CREATE OR REPLACE FUNCTION public.oauth_purge_expired(
  p_codes_expired_before TIMESTAMPTZ,
  p_tokens_ended_before TIMESTAMPTZ,
  p_unused_clients_created_before TIMESTAMPTZ,
  p_registration_ips_before TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_codes INTEGER;
  v_tokens INTEGER;
  v_clients INTEGER;
  v_registration_ips INTEGER;
BEGIN
  DELETE FROM public.oauth_authorization_codes
  WHERE expires_at < p_codes_expired_before;
  GET DIAGNOSTICS v_codes = ROW_COUNT;

  DELETE FROM public.oauth_tokens
  WHERE expires_at < p_tokens_ended_before
     OR (revoked_at < p_tokens_ended_before AND replaced_by IS NULL);
  GET DIAGNOSTICS v_tokens = ROW_COUNT;

  DELETE FROM public.oauth_clients AS c
  WHERE c.created_at < p_unused_clients_created_before
    AND NOT EXISTS (SELECT 1 FROM public.oauth_grants AS g WHERE g.client_id = c.client_id);
  GET DIAGNOSTICS v_clients = ROW_COUNT;

  UPDATE public.oauth_clients
  SET registration_ip_hash = NULL
  WHERE registration_ip_hash IS NOT NULL
    AND created_at < p_registration_ips_before;
  GET DIAGNOSTICS v_registration_ips = ROW_COUNT;

  RETURN jsonb_build_object(
    'codes', v_codes,
    'tokens', v_tokens,
    'clients', v_clients,
    'registration_ips', v_registration_ips
  );
END;
$$;

-- Service role only (the cron route). SECURITY INVOKER plus RLS without policies would already make it
-- a no-op for anyone else; revoking makes that explicit.
REVOKE ALL ON FUNCTION public.oauth_purge_expired(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.oauth_purge_expired(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ)
  TO service_role;

COMMENT ON FUNCTION public.oauth_purge_expired(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) IS
  'Deletes expired OAuth codes, ended tokens and never-used clients. Called by /api/cron/oauth-cleanup.';
