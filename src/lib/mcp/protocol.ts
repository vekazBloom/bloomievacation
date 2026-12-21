/**
 * Minimal, stateless MCP server over Streamable HTTP: every POST carries JSON-RPC and gets a
 * plain JSON response (no SSE stream, no session id). It is "dual-era" in the sense of the MCP
 * spec revision 2026-07-28 (basic/versioning):
 *
 * - Modern (2026-07-28): no handshake. Every request carries its protocol version and client
 *   capabilities in `params._meta`, mirrored in the MCP-Protocol-Version, Mcp-Method and Mcp-Name
 *   headers. Methods: server/discover, tools/list, tools/call, resources/list, resources/read,
 *   resources/templates/list. Results carry `resultType`, serverInfo in `_meta` and, for the
 *   cacheable ones, `ttlMs` / `cacheScope`.
 * - Legacy (2025-11-25 and earlier): an `initialize` request negotiates the version; then ping,
 *   tools/*, resources/* exactly as before. claude.ai and Claude Code connect this way today.
 *
 * The era is chosen per request: `initialize` is legacy; a request whose `_meta` carries a
 * protocol version, or whose MCP-Protocol-Version header names a modern version, is modern;
 * anything else is legacy.
 */
import type { McpTool, McpToolResult } from './catalog';
import { listWidgetResources, MCP_APPS_EXTENSION, readWidgetResource } from './widgets';

/** Versions served statelessly with per-request `_meta` (never negotiated through `initialize`). */
export const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'] as const;
/** Versions negotiated through `initialize`, newest first. */
export const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** Everything this server speaks, newest first: server/discover and UnsupportedProtocolVersion list it. */
export const SUPPORTED_PROTOCOL_VERSIONS = [...MODERN_PROTOCOL_VERSIONS, ...LEGACY_PROTOCOL_VERSIONS] as const;
/** What `initialize` answers when the client asks for a version this server does not know. */
export const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

export const SERVER_INFO = { name: 'bloomievacation', title: 'BloomieVacation', version: '1.0.0' };

export const SERVER_INSTRUCTIONS = [
  'BloomieVacation is a leave (vacation) management app. Every tool acts as the person who owns the API token,',
  'with exactly their permissions in the web app.',
  'Dates are YYYY-MM-DD. Working days exclude weekends and national holidays.',
  'Start with list_my_projects to get project ids.',
  'Project leads, project admins and system admins can see how many leave days their team has left with',
  'get_project_leave_balances (every member of a project, optionally one annual fund by grantYear)',
  'and get_user_leave_balance (one member).',
  'Before submit_leave_request, call preview_leave_request and confirm the dates and working-day count with the user.',
  'Before review_leave_request, cancel_leave_request, set_carry_over_decision or invite_user, confirm with the user.',
].join(' ');

export const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  resources: { listChanged: false },
  extensions: { [MCP_APPS_EXTENSION]: {} },
};

export const JSON_RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** Legacy versions only; 2026-07-28 uses -32602 for a missing resource and must not emit this. */
  resourceNotFound: -32002,
  headerMismatch: -32020,
  missingRequiredClientCapability: -32021,
  unsupportedProtocolVersion: -32022,
} as const;

/** Reserved `_meta` keys of 2026-07-28. */
export const MCP_META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
} as const;

type CacheHint = { ttlMs: number; cacheScope: 'public' | 'private' };

/**
 * Caching hints (2026-07-28 CacheableResult). The tool list depends on the caller's role, so it is
 * private and short-lived (tools/call checks permissions again anyway). Discovery and the widget
 * resources are the same for everyone.
 */
export const CACHE_HINTS = {
  discover: { ttlMs: 60 * 60 * 1000, cacheScope: 'public' },
  toolsList: { ttlMs: 5 * 60 * 1000, cacheScope: 'private' },
  resources: { ttlMs: 10 * 60 * 1000, cacheScope: 'public' },
} satisfies Record<string, CacheHint>;

type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

export type McpHandlerDeps = {
  listTools: () => Promise<McpTool[]>;
  /** Returns null when the tool does not exist (or the caller may not use it). */
  callTool: (name: string, args: unknown) => Promise<McpToolResult | null>;
};

/** Request headers (case-insensitive lookup, like `Headers`). */
export type HeaderReader = { get(name: string): string | null };

const NO_HEADERS: HeaderReader = { get: () => null };

/** `body: undefined` means "accepted, nothing to send back" (HTTP 202). */
export type McpHttpResult = { status: 200 | 202 | 400 | 404; body?: JsonRpcResponse | JsonRpcResponse[] };

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

function includes(list: readonly string[], value: unknown): value is string {
  return typeof value === 'string' && list.includes(value);
}

/** Legacy negotiation: echo a version we speak, else our default. 2026-07-28 is never negotiated here. */
function negotiateVersion(requested: unknown) {
  return includes(LEGACY_PROTOCOL_VERSIONS, requested) ? requested : DEFAULT_PROTOCOL_VERSION;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestId(message: Record<string, unknown>): string | number | null {
  return typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
}

// ---------------------------------------------------------------------------------------------
// Legacy era (2025-11-25 and earlier): unchanged behaviour
// ---------------------------------------------------------------------------------------------

async function handleLegacyMessage(message: unknown, deps: McpHandlerDeps): Promise<JsonRpcResponse | null> {
  if (!isObject(message) || message.jsonrpc !== '2.0') {
    return errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Invalid JSON-RPC 2.0 message.');
  }

  const id = requestId(message);
  const hasId = id !== null;

  // Responses from the client (we never send requests) and notifications get no reply.
  if (!('method' in message)) return null;
  if (typeof message.method !== 'string') {
    return errorResponse(id, JSON_RPC_ERRORS.invalidRequest, 'Missing method.');
  }
  if (!hasId) return null;

  const params = isObject(message.params) ? message.params : {};

  try {
    switch (message.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiateVersion(params.protocolVersion),
            capabilities: SERVER_CAPABILITIES,
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS,
          },
        };

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: await deps.listTools() } };

      case 'tools/call': {
        if (typeof params.name !== 'string' || !params.name) {
          return errorResponse(id, JSON_RPC_ERRORS.invalidParams, 'tools/call needs a tool name.');
        }
        const result = await deps.callTool(params.name, params.arguments);
        if (!result) {
          return errorResponse(id, JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${params.name}`);
        }
        return { jsonrpc: '2.0', id, result };
      }

      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: listWidgetResources() } };

      case 'resources/templates/list':
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };

      case 'resources/read': {
        const resource = typeof params.uri === 'string' ? readWidgetResource(params.uri) : null;
        if (!resource) {
          return errorResponse(id, JSON_RPC_ERRORS.resourceNotFound, `Resource not found: ${String(params.uri)}`);
        }
        return { jsonrpc: '2.0', id, result: { contents: [resource] } };
      }

      default:
        return errorResponse(id, JSON_RPC_ERRORS.methodNotFound, `Method not found: ${message.method}`);
    }
  } catch (error) {
    console.error('[mcp] request failed', message.method, error);
    return errorResponse(id, JSON_RPC_ERRORS.internalError, 'Internal server error.');
  }
}

async function handleLegacyPayload(payload: unknown, deps: McpHandlerDeps): Promise<McpHttpResult> {
  // JSON-RPC batches exist only in 2025-03-26 and earlier; kept for those clients.
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { status: 400, body: errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Empty batch.') };
    }
    const responses = (await Promise.all(payload.map((message) => handleLegacyMessage(message, deps)))).filter(
      (response): response is JsonRpcResponse => response !== null
    );
    return responses.length ? { status: 200, body: responses } : { status: 202 };
  }

  const response = await handleLegacyMessage(payload, deps);
  if (!response) return { status: 202 };
  return { status: 200, body: response };
}

// ---------------------------------------------------------------------------------------------
// Modern era (2026-07-28): stateless, version and capabilities on every request
// ---------------------------------------------------------------------------------------------

/** Request param mirrored in the Mcp-Name header, per method (prompts/get too, but we have no prompts). */
const MCP_NAME_PARAM: Record<string, 'name' | 'uri'> = {
  'tools/call': 'name',
  'resources/read': 'uri',
  'prompts/get': 'name',
};

const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';

/**
 * Header values that are not plain ASCII travel as `=?base64?{Base64}?=`. Returns the decoded value,
 * the value itself when it is not encoded, or null for a malformed encoding.
 */
export function decodeMcpHeaderValue(value: string): string | null {
  if (!value.startsWith(BASE64_SENTINEL_PREFIX) || !value.endsWith(BASE64_SENTINEL_SUFFIX)) return value;
  if (value.length < BASE64_SENTINEL_PREFIX.length + BASE64_SENTINEL_SUFFIX.length) return null;
  const encoded = value.slice(BASE64_SENTINEL_PREFIX.length, value.length - BASE64_SENTINEL_SUFFIX.length);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) return null;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  // Round trip: rejects invalid UTF-8 and non-canonical padding bits.
  return Buffer.from(decoded, 'utf8').toString('base64') === encoded ? decoded : null;
}

function headerMismatch(id: JsonRpcId, message: string): McpHttpResult {
  return { status: 400, body: errorResponse(id, JSON_RPC_ERRORS.headerMismatch, message) };
}

/** A complete result in the 2026-07-28 shape: resultType plus serverInfo in `_meta`. */
function modernResult(id: JsonRpcId, result: Record<string, unknown>): McpHttpResult {
  const meta = isObject(result._meta) ? result._meta : {};
  return {
    status: 200,
    body: {
      jsonrpc: '2.0',
      id,
      result: { ...result, resultType: 'complete', _meta: { ...meta, [MCP_META.serverInfo]: SERVER_INFO } },
    },
  };
}

/** Checks the per-request `_meta` and the mirrored headers; null when the request may proceed. */
function validateModernRequest(
  id: JsonRpcId,
  method: string,
  params: Record<string, unknown> | null,
  headers: HeaderReader
): McpHttpResult | null {
  const meta = params && isObject(params._meta) ? params._meta : null;
  const version = meta?.[MCP_META.protocolVersion];
  if (typeof version !== 'string' || !version) {
    return {
      status: 400,
      body: errorResponse(id, JSON_RPC_ERRORS.invalidParams, `params._meta["${MCP_META.protocolVersion}"] is required.`),
    };
  }
  if (!isObject(meta?.[MCP_META.clientCapabilities])) {
    return {
      status: 400,
      body: errorResponse(
        id,
        JSON_RPC_ERRORS.invalidParams,
        `params._meta["${MCP_META.clientCapabilities}"] is required (an object; {} for none).`
      ),
    };
  }

  const versionHeader = headers.get('mcp-protocol-version');
  if (versionHeader === null) return headerMismatch(id, 'Missing MCP-Protocol-Version header.');
  if (versionHeader !== version) {
    return headerMismatch(
      id,
      `Header mismatch: MCP-Protocol-Version header value '${versionHeader}' does not match body value '${version}'`
    );
  }
  if (!includes(MODERN_PROTOCOL_VERSIONS, version)) {
    return {
      status: 400,
      body: errorResponse(id, JSON_RPC_ERRORS.unsupportedProtocolVersion, 'Unsupported protocol version', {
        supported: [...SUPPORTED_PROTOCOL_VERSIONS],
        requested: version,
      }),
    };
  }

  const methodHeader = headers.get('mcp-method');
  if (methodHeader === null) return headerMismatch(id, 'Missing Mcp-Method header.');
  if (methodHeader !== method) {
    return headerMismatch(id, `Header mismatch: Mcp-Method header value '${methodHeader}' does not match body value '${method}'`);
  }

  const nameParam = MCP_NAME_PARAM[method];
  if (nameParam) {
    const rawName = headers.get('mcp-name');
    if (rawName === null) return headerMismatch(id, 'Missing Mcp-Name header.');
    const name = decodeMcpHeaderValue(rawName);
    if (name === null) return headerMismatch(id, 'Mcp-Name header has an invalid Base64 encoding.');
    const bodyValue = params?.[nameParam];
    if (typeof bodyValue !== 'string' || name !== bodyValue) {
      return headerMismatch(
        id,
        `Header mismatch: Mcp-Name header value '${rawName}' does not match body value '${String(bodyValue ?? '')}'`
      );
    }
  }
  return null;
}

async function handleModernPayload(payload: unknown, deps: McpHandlerDeps, headers: HeaderReader): Promise<McpHttpResult> {
  if (Array.isArray(payload)) {
    return {
      status: 400,
      body: errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Send one JSON-RPC request per POST; batches are not supported.'),
    };
  }
  if (!isObject(payload) || payload.jsonrpc !== '2.0') {
    return { status: 400, body: errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Invalid JSON-RPC 2.0 message.') };
  }
  const id = requestId(payload);
  if (!('method' in payload)) {
    // This server never sends requests, so there is nothing a client could be answering.
    return { status: 400, body: errorResponse(id, JSON_RPC_ERRORS.invalidRequest, 'Clients must not send JSON-RPC responses.') };
  }
  if (typeof payload.method !== 'string') {
    return { status: 400, body: errorResponse(id, JSON_RPC_ERRORS.invalidRequest, 'Missing method.') };
  }
  // 2026-07-28 defines no client-to-server notifications over HTTP; accept and ignore any.
  if (id === null) return { status: 202 };

  const method = payload.method;
  const params = isObject(payload.params) ? payload.params : null;
  const invalid = validateModernRequest(id, method, params, headers);
  if (invalid) return invalid;
  const args = params ?? {};

  try {
    switch (method) {
      case 'server/discover':
        return modernResult(id, {
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          capabilities: SERVER_CAPABILITIES,
          instructions: SERVER_INSTRUCTIONS,
          ...CACHE_HINTS.discover,
        });

      case 'tools/list':
        return modernResult(id, { tools: await deps.listTools(), ...CACHE_HINTS.toolsList });

      case 'tools/call': {
        const name = args.name as string;
        const result = await deps.callTool(name, args.arguments);
        if (!result) {
          return { status: 200, body: errorResponse(id, JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${name}`) };
        }
        return modernResult(id, result);
      }

      case 'resources/list':
        return modernResult(id, { resources: listWidgetResources(), ...CACHE_HINTS.resources });

      case 'resources/templates/list':
        return modernResult(id, { resourceTemplates: [], ...CACHE_HINTS.resources });

      case 'resources/read': {
        const uri = args.uri as string;
        const resource = readWidgetResource(uri);
        if (!resource) {
          return {
            status: 200,
            body: errorResponse(id, JSON_RPC_ERRORS.invalidParams, `Resource not found: ${uri}`, { uri }),
          };
        }
        return modernResult(id, { contents: [resource], ...CACHE_HINTS.resources });
      }

      default:
        // Includes ping, logging/setLevel and resources/subscribe, which 2026-07-28 removed.
        return { status: 404, body: errorResponse(id, JSON_RPC_ERRORS.methodNotFound, `Method not found: ${method}`) };
    }
  } catch (error) {
    console.error('[mcp] request failed', method, error);
    return { status: 200, body: errorResponse(id, JSON_RPC_ERRORS.internalError, 'Internal server error.') };
  }
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/** Modern when the body's `_meta` names a protocol version or the header names a modern one; `initialize` is always legacy. */
export function isModernRequest(payload: unknown, headers: HeaderReader = NO_HEADERS) {
  if (isObject(payload) && payload.method === 'initialize') return false;
  if (includes(MODERN_PROTOCOL_VERSIONS, headers.get('mcp-protocol-version'))) return true;
  if (!isObject(payload) || !isObject(payload.params)) return false;
  const meta = payload.params._meta;
  return isObject(meta) && MCP_META.protocolVersion in meta;
}

/**
 * Handles one POSTed JSON-RPC payload. HTTP status follows the 2026-07-28 transport for modern
 * requests (400 for header, version and `_meta` problems, 404 for unknown methods); every other
 * JSON-RPC error, and everything in the legacy era, is a 200 with the error in the body.
 */
export async function handleMcpPayload(
  payload: unknown,
  deps: McpHandlerDeps,
  headers: HeaderReader = NO_HEADERS
): Promise<McpHttpResult> {
  return isModernRequest(payload, headers)
    ? handleModernPayload(payload, deps, headers)
    : handleLegacyPayload(payload, deps);
}
