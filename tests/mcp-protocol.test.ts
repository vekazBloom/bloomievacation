import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PROTOCOL_VERSION,
  handleMcpPayload,
  JSON_RPC_ERRORS,
  type McpHandlerDeps,
} from '../src/lib/mcp/protocol';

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
