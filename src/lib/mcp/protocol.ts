/**
 * Minimal, stateless MCP server over Streamable HTTP: every POST carries JSON-RPC and gets a
 * plain JSON response (no SSE stream, no session id). It serves initialize, ping, tools/list,
 * tools/call, and the read-only widget resources of the MCP Apps extension (resources/list,
 * resources/read).
 */
import type { McpTool, McpToolResult } from './catalog';
import { listWidgetResources, MCP_APPS_EXTENSION, readWidgetResource } from './widgets';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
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

export const JSON_RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  resourceNotFound: -32002,
} as const;

type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

export type McpHandlerDeps = {
  listTools: () => Promise<McpTool[]>;
  /** Returns null when the tool does not exist (or the caller may not use it). */
  callTool: (name: string, args: unknown) => Promise<McpToolResult | null>;
};

/** `body: undefined` means "accepted, nothing to send back" (HTTP 202). */
export type McpHttpResult = { status: 200 | 202 | 400; body?: JsonRpcResponse | JsonRpcResponse[] };

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function negotiateVersion(requested: unknown) {
  return typeof requested === 'string' &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : DEFAULT_PROTOCOL_VERSION;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function handleMessage(message: unknown, deps: McpHandlerDeps): Promise<JsonRpcResponse | null> {
  if (!isObject(message) || message.jsonrpc !== '2.0') {
    return errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Invalid JSON-RPC 2.0 message.');
  }

  const hasId = 'id' in message && (typeof message.id === 'string' || typeof message.id === 'number');
  const id = hasId ? (message.id as string | number) : null;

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
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
              extensions: { [MCP_APPS_EXTENSION]: {} },
            },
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

export async function handleMcpPayload(payload: unknown, deps: McpHandlerDeps): Promise<McpHttpResult> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { status: 400, body: errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Empty batch.') };
    }
    const responses = (await Promise.all(payload.map((message) => handleMessage(message, deps)))).filter(
      (response): response is JsonRpcResponse => response !== null
    );
    return responses.length ? { status: 200, body: responses } : { status: 202 };
  }

  const response = await handleMessage(payload, deps);
  if (!response) return { status: 202 };
  return { status: 200, body: response };
}
