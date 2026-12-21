import { NextRequest, NextResponse } from 'next/server';
import { buildBotToolContext } from '@/lib/bot/tools';
import { getUserBotCapabilities } from '@/lib/bot/user-context';
import { authenticateMcpRequest } from '@/lib/mcp/auth';
import { isAllowedMcpOrigin, mcpCorsHeaders } from '@/lib/mcp/origin';
import { getAppUrl } from '@/lib/email/app-url';
import { handleMcpPayload, JSON_RPC_ERRORS } from '@/lib/mcp/protocol';
import { describeTool, type McpToolSpec } from '@/lib/mcp/catalog';
import { allowedToolSpecs, callAllowedTool } from '@/lib/mcp/tools';
import { mcpWwwAuthenticate, oauthEndpoints } from '@/lib/oauth/config';
import { originFromHeaders } from '@/lib/oauth/origin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

const MAX_BODY_BYTES = 256 * 1024;

function jsonRpcError(status: number, code: number, message: string, headers?: HeadersInit) {
  return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status, headers });
}

async function handlePost(request: NextRequest) {
  if (!isAllowedMcpOrigin(request.headers.get('origin'), request.nextUrl.origin)) {
    return jsonRpcError(403, JSON_RPC_ERRORS.invalidRequest, 'Origin not allowed.');
  }

  const origin = originFromHeaders(request.headers, request.nextUrl.origin);
  const auth = await authenticateMcpRequest(request.headers.get('authorization'), oauthEndpoints(origin).resource);
  if (!auth.ok) {
    // resource_metadata lets OAuth clients (claude.ai custom connectors) discover how to sign in.
    return jsonRpcError(
      401,
      JSON_RPC_ERRORS.invalidRequest,
      auth.reason === 'missing'
        ? 'Missing API token. Add this server as a connector in Claude and sign in, or create a personal token under Profile → Claude (MCP) access and send it as "Authorization: Bearer <token>".'
        : auth.via === 'oauth'
          ? 'Invalid, expired or revoked access token. Sign in again.'
          : 'Invalid, expired or revoked API token. Create a new one under Profile → Claude (MCP) access.',
      { 'WWW-Authenticate': mcpWwwAuthenticate(origin, auth.reason === 'missing' ? undefined : 'invalid_token') }
    );
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return jsonRpcError(413, JSON_RPC_ERRORS.invalidRequest, 'Request body too large.');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return jsonRpcError(400, JSON_RPC_ERRORS.parseError, 'Body is not valid JSON.');
  }

  const userId = auth.userId;
  const ctx = buildBotToolContext(userId);
  // Permissions are looked up per request, so role changes apply immediately.
  let allowedTools: McpToolSpec[] | null = null;
  async function getAllowedTools() {
    if (!allowedTools) {
      const caps = await getUserBotCapabilities(ctx.supabase, userId);
      allowedTools = allowedToolSpecs(caps.tiers);
    }
    return allowedTools;
  }

  // The headers carry the 2026-07-28 request metadata (MCP-Protocol-Version, Mcp-Method, Mcp-Name).
  // Mcp-Session-Id and Last-Event-ID are ignored: this server has no sessions and no streams.
  const result = await handleMcpPayload(
    payload,
    {
      listTools: async () => (await getAllowedTools()).map(describeTool),
      callTool: async (name, args) =>
        callAllowedTool(await getAllowedTools(), ctx, name, args, { appUrl: getAppUrl() }),
    },
    request.headers
  );

  if (result.status === 202) return new NextResponse(null, { status: 202 });
  return NextResponse.json(result.body, { status: result.status });
}

function withCors(request: NextRequest, response: NextResponse) {
  for (const [key, value] of Object.entries(mcpCorsHeaders(request.headers.get('origin'), request.nextUrl.origin))) {
    response.headers.set(key, value);
  }
  return response;
}

export async function POST(request: NextRequest) {
  return withCors(request, await handlePost(request));
}

/** CORS preflight for browser-based clients on an allowed origin. */
export function OPTIONS(request: NextRequest) {
  return withCors(request, new NextResponse(null, { status: 204, headers: { Allow: 'POST, OPTIONS' } }));
}

function methodNotAllowed(request: NextRequest) {
  // No server-initiated stream: this server only answers POSTed JSON-RPC.
  return withCors(request, new NextResponse(null, { status: 405, headers: { Allow: 'POST' } }));
}

export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
