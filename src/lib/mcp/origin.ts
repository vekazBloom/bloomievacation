/**
 * Claude's own web origins. claude.ai (and Claude Desktop, which goes through the same connector
 * backend) send `Origin: https://claude.ai` when they call a custom connector, so refusing it makes
 * the connector fail with "Couldn't reach" before sign-in can even start.
 */
export const CLAUDE_ORIGINS = ['https://claude.ai', 'https://claude.com'] as const;

function originOf(value: string | undefined | null) {
  if (!value) return null;
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).origin;
  } catch {
    return null;
  }
}

/**
 * Browsers always send Origin; command-line MCP clients (Claude Code, mcp-remote) don't. Allowed:
 * no Origin, this app's own origin, Claude's origins, and any origin listed in MCP_ALLOWED_ORIGINS
 * (comma-separated). Everything else is refused, so an arbitrary web page cannot drive the endpoint
 * with a token it somehow got hold of.
 */
export function isAllowedMcpOrigin(
  origin: string | null,
  requestOrigin: string,
  env: Record<string, string | undefined> = process.env
) {
  if (!origin) return true;
  const allowed = new Set<string>([requestOrigin, ...CLAUDE_ORIGINS]);
  const configured = [env.NEXT_PUBLIC_APP_URL, env.APP_URL, ...(env.MCP_ALLOWED_ORIGINS ?? '').split(',')];
  for (const value of configured) {
    const normalized = originOf(value?.trim());
    if (normalized) allowed.add(normalized);
  }
  return allowed.has(origin);
}

/**
 * CORS headers for an allowed browser origin (empty for no Origin or a refused one). The client
 * must be able to read WWW-Authenticate on a 401 to find the OAuth metadata.
 */
export function mcpCorsHeaders(origin: string | null, requestOrigin: string): Record<string, string> {
  if (!origin || !isAllowedMcpOrigin(origin, requestOrigin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
