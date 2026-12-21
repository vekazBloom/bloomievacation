import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CACHE_HINTS,
  decodeMcpHeaderValue,
  DEFAULT_PROTOCOL_VERSION,
  handleMcpPayload,
  isModernRequest,
  JSON_RPC_ERRORS,
  LEGACY_PROTOCOL_VERSIONS,
  MCP_META,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  type McpHandlerDeps,
} from '../src/lib/mcp/protocol';
import { widgetUri } from '../src/lib/mcp/widgets';

const calls: Array<{ name: string; args: unknown }> = [];
const deps: McpHandlerDeps = {
  listTools: async () => [
    { name: 'get_leave_balance', description: 'balance', inputSchema: { type: 'object', properties: {} } },
  ],
  callTool: async (name, args) => {
    calls.push({ name, args });
    if (name !== 'get_leave_balance') return null;
    return { content: [{ type: 'text', text: '{"annual":12}' }] };
  },
};

test('initialize echoes a supported protocol version and advertises tools', async () => {
  const res = await handleMcpPayload(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } },
    deps
  );
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.id, 1);
  assert.equal(body.result.protocolVersion, '2025-03-26');
  assert.deepEqual(body.result.capabilities, {
    tools: { listChanged: false },
    resources: { listChanged: false },
    extensions: { 'io.modelcontextprotocol/ui': {} },
  });
  assert.equal(body.result.serverInfo.name, 'bloomievacation');
});

test('initialize falls back to the default version for unknown versions', async () => {
  const res = await handleMcpPayload(
    { jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '1999-01-01' } },
    deps
  );
  assert.equal((res.body as any).result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
});

test('notifications and client responses get 202 with no body', async () => {
  assert.deepEqual(await handleMcpPayload({ jsonrpc: '2.0', method: 'notifications/initialized' }, deps), {
    status: 202,
  });
  assert.deepEqual(await handleMcpPayload({ jsonrpc: '2.0', id: 3, result: {} }, deps), { status: 202 });
});

test('ping and tools/list', async () => {
  const ping = await handleMcpPayload({ jsonrpc: '2.0', id: 2, method: 'ping' }, deps);
  assert.deepEqual(ping.body, { jsonrpc: '2.0', id: 2, result: {} });

  const list = await handleMcpPayload({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, deps);
  assert.equal((list.body as any).result.tools[0].name, 'get_leave_balance');
});

test('tools/call passes arguments through and returns the tool result', async () => {
  calls.length = 0;
  const res = await handleMcpPayload(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_leave_balance', arguments: { x: 1 } } },
    deps
  );
  assert.deepEqual(calls, [{ name: 'get_leave_balance', args: { x: 1 } }]);
  assert.equal((res.body as any).result.content[0].text, '{"annual":12}');
});

test('unknown tools and methods are JSON-RPC errors', async () => {
  const tool = await handleMcpPayload(
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'drop_database' } },
    deps
  );
  assert.equal((tool.body as any).error.code, JSON_RPC_ERRORS.invalidParams);

  const missingName = await handleMcpPayload({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} }, deps);
  assert.equal((missingName.body as any).error.code, JSON_RPC_ERRORS.invalidParams);

  const method = await handleMcpPayload({ jsonrpc: '2.0', id: 8, method: 'prompts/list' }, deps);
  assert.equal((method.body as any).error.code, JSON_RPC_ERRORS.methodNotFound);
});

test('invalid messages and batches', async () => {
  const invalid = await handleMcpPayload({ id: 9, method: 'ping' }, deps);
  assert.equal((invalid.body as any).error.code, JSON_RPC_ERRORS.invalidRequest);

  assert.equal((await handleMcpPayload([], deps)).status, 400);

  const batch = await handleMcpPayload(
    [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 10, method: 'ping' },
    ],
    deps
  );
  assert.equal(batch.status, 200);
  assert.equal((batch.body as any[]).length, 1);
});

test('a throwing dependency becomes an internal error, not a crash', async () => {
  const res = await handleMcpPayload(
    { jsonrpc: '2.0', id: 11, method: 'tools/list' },
    { ...deps, listTools: async () => Promise.reject(new Error('db down')) }
  );
  assert.equal((res.body as any).error.code, JSON_RPC_ERRORS.internalError);
});

// --- 2026-07-28 (modern era): stateless, `_meta` and mirrored headers on every request ------------

const MODERN = '2026-07-28';

function headerReader(values: Record<string, string | undefined>) {
  const lower = Object.fromEntries(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

function modernRequest(method: string, params: Record<string, unknown> = {}, id: string | number = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        [MCP_META.protocolVersion]: MODERN,
        [MCP_META.clientCapabilities]: {},
        [MCP_META.clientInfo]: { name: 'test-client', version: '1.0.0' },
      },
    },
  };
}

function modernHeaders(method: string, extra: Record<string, string | undefined> = {}) {
  return headerReader({ 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method, ...extra });
}

test('2026-07-28 is supported, but only statelessly: initialize never negotiates it', async () => {
  assert.equal(SUPPORTED_PROTOCOL_VERSIONS[0], MODERN);
  assert.ok(!(LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(MODERN));
  const res = await handleMcpPayload(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MODERN, capabilities: {} } },
    deps,
    headerReader({ 'MCP-Protocol-Version': MODERN })
  );
  assert.equal(res.status, 200);
  assert.equal((res.body as any).result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
  assert.equal('resultType' in (res.body as any).result, false);
});

test('era selection: initialize and header-less requests are legacy; _meta or a modern header is modern', () => {
  assert.equal(isModernRequest(modernRequest('tools/list')), true);
  assert.equal(isModernRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, headerReader({ 'MCP-Protocol-Version': MODERN })), true);
  assert.equal(isModernRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, headerReader({ 'MCP-Protocol-Version': '2025-11-25' })), false);
  assert.equal(isModernRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), false);
  assert.equal(isModernRequest({ ...modernRequest('initialize') }), false);
});

test('legacy 2025-11-25 requests are served exactly as before (no resultType, ping works)', async () => {
  const legacy = headerReader({ 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Session-Id': 'ignored' });
  const list = await handleMcpPayload({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, deps, legacy);
  assert.deepEqual(Object.keys((list.body as any).result), ['tools']);
  const ping = await handleMcpPayload({ jsonrpc: '2.0', id: 2, method: 'ping' }, deps, legacy);
  assert.deepEqual(ping.body, { jsonrpc: '2.0', id: 2, result: {} });
  const missing = await handleMcpPayload(
    { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://nope' } },
    deps,
    legacy
  );
  assert.equal((missing.body as any).error.code, JSON_RPC_ERRORS.resourceNotFound);
});

test('server/discover: versions, capabilities, instructions, caching hints and serverInfo', async () => {
  const res = await handleMcpPayload(modernRequest('server/discover', {}, 'd1'), deps, modernHeaders('server/discover'));
  assert.equal(res.status, 200);
  const result = (res.body as any).result;
  assert.equal((res.body as any).id, 'd1');
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(result.supportedVersions, [...SUPPORTED_PROTOCOL_VERSIONS]);
  assert.ok(result.supportedVersions.includes('2025-11-25'));
  assert.deepEqual(result.capabilities.extensions, { 'io.modelcontextprotocol/ui': {} });
  assert.ok(result.capabilities.tools);
  assert.match(result.instructions, /BloomieVacation/);
  assert.equal(result.ttlMs, CACHE_HINTS.discover.ttlMs);
  assert.equal(result.cacheScope, 'public');
  assert.deepEqual(result._meta[MCP_META.serverInfo], SERVER_INFO);
});

test('modern tools/list is private (it depends on the caller) and carries resultType', async () => {
  const res = await handleMcpPayload(modernRequest('tools/list'), deps, modernHeaders('tools/list'));
  assert.equal(res.status, 200);
  const result = (res.body as any).result;
  assert.equal(result.tools[0].name, 'get_leave_balance');
  assert.equal(result.resultType, 'complete');
  assert.equal(result.cacheScope, 'private');
  assert.ok(result.ttlMs >= 0);
  assert.equal(result._meta[MCP_META.serverInfo].name, 'bloomievacation');
});

test('modern tools/call needs a matching Mcp-Name and returns a complete result', async () => {
  calls.length = 0;
  const request = modernRequest('tools/call', { name: 'get_leave_balance', arguments: { y: 2 } });
  const res = await handleMcpPayload(request, deps, modernHeaders('tools/call', { 'Mcp-Name': 'get_leave_balance' }));
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [{ name: 'get_leave_balance', args: { y: 2 } }]);
  const result = (res.body as any).result;
  assert.equal(result.resultType, 'complete');
  assert.equal(result.content[0].text, '{"annual":12}');
  assert.equal('ttlMs' in result, false);

  const unknown = await handleMcpPayload(
    modernRequest('tools/call', { name: 'drop_database' }),
    deps,
    modernHeaders('tools/call', { 'Mcp-Name': 'drop_database' })
  );
  assert.equal(unknown.status, 200);
  assert.equal((unknown.body as any).error.code, JSON_RPC_ERRORS.invalidParams);
});

test('Mcp-Name may be Base64-encoded with the =?base64?…?= sentinel', async () => {
  const encoded = `=?base64?${Buffer.from('get_leave_balance').toString('base64')}?=`;
  assert.equal(decodeMcpHeaderValue(encoded), 'get_leave_balance');
  assert.equal(decodeMcpHeaderValue('plain'), 'plain');
  assert.equal(decodeMcpHeaderValue('=?base64?not base64!?='), null);
  assert.equal(decodeMcpHeaderValue(`=?base64?${Buffer.from('čćž').toString('base64')}?=`), 'čćž');
  const res = await handleMcpPayload(
    modernRequest('tools/call', { name: 'get_leave_balance' }),
    deps,
    modernHeaders('tools/call', { 'Mcp-Name': encoded })
  );
  assert.equal(res.status, 200);
  assert.equal((res.body as any).result.resultType, 'complete');
});

test('header problems are 400 HeaderMismatch (-32020)', async () => {
  const cases: Array<[unknown, Record<string, string | undefined>]> = [
    [modernRequest('tools/list'), { 'MCP-Protocol-Version': undefined, 'Mcp-Method': 'tools/list' }],
    [modernRequest('tools/list'), { 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Method': 'tools/list' }],
    [modernRequest('tools/list'), { 'MCP-Protocol-Version': MODERN }],
    [modernRequest('tools/list'), { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call' }],
    [modernRequest('tools/call', { name: 'get_leave_balance' }), { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call' }],
    [
      modernRequest('tools/call', { name: 'get_leave_balance' }),
      { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'submit_leave_request' },
    ],
    [
      modernRequest('resources/read', { uri: widgetUri('leave-balance') }),
      { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'resources/read', 'Mcp-Name': 'ui://other' },
    ],
    [
      modernRequest('tools/call', { name: 'get_leave_balance' }),
      { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': '=?base64?***?=' },
    ],
  ];
  for (const [payload, headers] of cases) {
    const res = await handleMcpPayload(payload, deps, headerReader(headers));
    assert.equal(res.status, 400, JSON.stringify(headers));
    assert.equal((res.body as any).error.code, JSON_RPC_ERRORS.headerMismatch, JSON.stringify(headers));
    assert.equal((res.body as any).id, 1);
  }
});

test('an unsupported modern version is 400 UnsupportedProtocolVersion (-32022) listing what is supported', async () => {
  const request = modernRequest('tools/list');
  (request.params._meta as any)[MCP_META.protocolVersion] = '2099-01-01';
  const res = await handleMcpPayload(request, deps, headerReader({ 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' }));
  assert.equal(res.status, 400);
  const error = (res.body as any).error;
  assert.equal(error.code, JSON_RPC_ERRORS.unsupportedProtocolVersion);
  assert.deepEqual(error.data, { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: '2099-01-01' });
});

test('missing required _meta fields are 400 Invalid params', async () => {
  const noMeta = await handleMcpPayload({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, deps, modernHeaders('tools/list'));
  assert.equal(noMeta.status, 400);
  assert.equal((noMeta.body as any).error.code, JSON_RPC_ERRORS.invalidParams);

  const noCaps = modernRequest('tools/list');
  delete (noCaps.params._meta as any)[MCP_META.clientCapabilities];
  const res = await handleMcpPayload(noCaps, deps, modernHeaders('tools/list'));
  assert.equal(res.status, 400);
  assert.equal((res.body as any).error.code, JSON_RPC_ERRORS.invalidParams);
});

test('removed and unknown methods are 404 Method not found in the modern era', async () => {
  for (const method of ['ping', 'logging/setLevel', 'resources/subscribe', 'prompts/list']) {
    const res = await handleMcpPayload(modernRequest(method), deps, modernHeaders(method));
    assert.equal(res.status, 404, method);
    assert.equal((res.body as any).error.code, JSON_RPC_ERRORS.methodNotFound, method);
  }
});

test('modern resources: list, read (cacheable, public) and a missing resource is -32602', async () => {
  const list = await handleMcpPayload(modernRequest('resources/list'), deps, modernHeaders('resources/list'));
  const listResult = (list.body as any).result;
  assert.ok(listResult.resources.length > 0);
  assert.equal(listResult.cacheScope, 'public');
  assert.equal(listResult.resultType, 'complete');

  const uri = widgetUri('leave-balance');
  const read = await handleMcpPayload(
    modernRequest('resources/read', { uri }),
    deps,
    modernHeaders('resources/read', { 'Mcp-Name': uri })
  );
  const readResult = (read.body as any).result;
  assert.equal(readResult.contents[0].uri, uri);
  assert.equal(readResult.ttlMs, CACHE_HINTS.resources.ttlMs);
  assert.ok(readResult._meta[MCP_META.serverInfo]);

  const missing = await handleMcpPayload(
    modernRequest('resources/read', { uri: 'ui://bloomievacation/nope.html' }),
    deps,
    modernHeaders('resources/read', { 'Mcp-Name': 'ui://bloomievacation/nope.html' })
  );
  assert.equal((missing.body as any).error.code, JSON_RPC_ERRORS.invalidParams);
  assert.deepEqual((missing.body as any).error.data, { uri: 'ui://bloomievacation/nope.html' });

  const templates = await handleMcpPayload(modernRequest('resources/templates/list'), deps, modernHeaders('resources/templates/list'));
  assert.deepEqual((templates.body as any).result.resourceTemplates, []);
});

test('modern bodies are one request: batches and client responses are 400, notifications 202', async () => {
  const batch = await handleMcpPayload([modernRequest('tools/list')], deps, modernHeaders('tools/list'));
  assert.equal(batch.status, 400);
  assert.equal((batch.body as any).error.code, JSON_RPC_ERRORS.invalidRequest);

  const response = await handleMcpPayload({ jsonrpc: '2.0', id: 3, result: {} }, deps, modernHeaders('x'));
  assert.equal(response.status, 400);

  const notification = { jsonrpc: '2.0', method: 'notifications/cancelled', params: modernRequest('x').params };
  assert.deepEqual(await handleMcpPayload(notification, deps, modernHeaders('notifications/cancelled')), { status: 202 });
});
