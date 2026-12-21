-- Client ID Metadata Documents for the OAuth server of /api/mcp (MCP spec 2026-07-28, client
-- registration; draft-ietf-oauth-client-id-metadata-document). A client may now use an https URL as
-- its client_id; the server fetches the JSON metadata published at that URL instead of the client
-- registering first. Dynamic client registration (036_oauth.sql) keeps working unchanged.
--
-- Fetched clients are stored in oauth_clients, so grants, codes and tokens can reference them by
-- that URL (client_id is TEXT). metadata_expires_at is how long the fetched copy is used before the
-- document is fetched again (its HTTP cache headers, between 1 minute and 24 hours).
--
-- Numbered 038 because 037_oauth_hardening.sql is in progress on another branch; this one does not
-- depend on it.
--
-- Run this before deploying the code that advertises client_id_metadata_document_supported: true.
-- Until it has run, registration and existing clients keep working, but a client that uses a
-- metadata document URL would fail to sign in.

ALTER TABLE public.oauth_clients
  ADD COLUMN IF NOT EXISTS registration_type TEXT NOT NULL DEFAULT 'dynamic',
  ADD COLUMN IF NOT EXISTS metadata_fetched_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS metadata_expires_at TIMESTAMPTZ;

-- A registered client never has an https:// id (they are bvcl_…), and a metadata document client is
-- always a public client whose id is the document URL.
ALTER TABLE public.oauth_clients DROP CONSTRAINT IF EXISTS oauth_clients_registration_type_check;
ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_registration_type_check CHECK (
  (
    registration_type = 'dynamic'
    AND client_id NOT LIKE 'https://%'
    AND metadata_fetched_at IS NULL
    AND metadata_expires_at IS NULL
  )
  OR (
    registration_type = 'metadata_document'
    AND client_id LIKE 'https://%'
    AND char_length(client_id) <= 2000
    AND client_secret_hash IS NULL
    AND token_endpoint_auth_method = 'none'
    AND metadata_fetched_at IS NOT NULL
    AND metadata_expires_at IS NOT NULL
  )
);

COMMENT ON COLUMN public.oauth_clients.registration_type IS
  'dynamic: registered via POST /api/oauth/register (RFC 7591). metadata_document: client_id is an https URL whose Client ID Metadata Document was fetched.';
COMMENT ON COLUMN public.oauth_clients.metadata_fetched_at IS
  'Metadata document clients: when the document was last fetched.';
COMMENT ON COLUMN public.oauth_clients.metadata_expires_at IS
  'Metadata document clients: the stored copy is used until then, after that the document is fetched again.';
COMMENT ON TABLE public.oauth_clients IS
  'OAuth clients of the MCP endpoint: dynamically registered, or fetched from a Client ID Metadata Document. Service role only.';
