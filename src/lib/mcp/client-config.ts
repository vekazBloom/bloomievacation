/** Copy-paste setup snippets shown on the profile page and in docs/mcp.md. */

export const MCP_SERVER_NAME = 'bloomievacation';

export function mcpEndpointUrl(appOrigin: string) {
  return `${appOrigin.replace(/\/+$/, '')}/api/mcp`;
}

/** Claude Code: native HTTP transport, user scope so it works in every project. */
export function claudeCodeCommand(endpoint: string, token: string) {
  return `claude mcp add --scope user --transport http ${MCP_SERVER_NAME} ${endpoint} --header "Authorization: Bearer ${token}"`;
}

/**
 * Claude Desktop: bridged through mcp-remote (needs Node 18+). The header value goes through an
 * env var, because some clients mangle spaces inside args.
 */
export function claudeDesktopConfig(endpoint: string, token: string) {
  return JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: 'npx',
          args: ['-y', 'mcp-remote', endpoint, '--header', 'Authorization:${BLOOMIE_AUTH}'],
          env: { BLOOMIE_AUTH: `Bearer ${token}` },
        },
      },
    },
    null,
    2
  );
}
