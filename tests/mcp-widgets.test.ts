import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { describeTool, MCP_TOOL_SPECS, runToolSafely } from '../src/lib/mcp/catalog';
import { handleMcpPayload, JSON_RPC_ERRORS, type McpHandlerDeps } from '../src/lib/mcp/protocol';
import {
  listWidgetResources,
  MCP_APP_MIME_TYPE,
  MCP_APPS_EXTENSION,
  readWidgetResource,
  toolUiMeta,
  WIDGET_FOR_TOOL,
  widgetStructuredContent,
  widgetUri,
} from '../src/lib/mcp/widgets';

const deps: McpHandlerDeps = {
  listTools: async () => [],
  callTool: async () => null,
};

test('every widget resource is an MCP App page whose script parses', () => {
  const resources = listWidgetResources();
  assert.equal(resources.length, 3);
  for (const resource of resources) {
    assert.match(resource.uri, /^ui:\/\//);
    assert.equal(resource.mimeType, MCP_APP_MIME_TYPE);

    const read = readWidgetResource(resource.uri);
    assert.ok(read, resource.uri);
    assert.equal(read.mimeType, 'text/html;profile=mcp-app');
    assert.match(read.text, /^<!DOCTYPE html>/);
    assert.match(read.text, new RegExp(`data-kind="${resource.name}"`));
    assert.match(read.text, /ui\/initialize/);
    assert.doesNotMatch(read.text, /<script[^>]+src=/, 'no external scripts (blocked by the default CSP)');

    const script = read.text.split('<script>')[1].split('</script>')[0];
    assert.doesNotThrow(() => new vm.Script(script), `${resource.uri} has a JS syntax error`);
  }
  assert.equal(readWidgetResource('ui://bloomievacation/nope.html'), null);
});

test('widget tools advertise their resource; other tools do not', () => {
  for (const [tool, kind] of Object.entries(WIDGET_FOR_TOOL)) {
    const spec = MCP_TOOL_SPECS.find((s) => s.name === tool);
    assert.ok(spec, `${tool} is in the catalog`);
    const described = describeTool(spec);
    assert.deepEqual(described._meta, { ui: { resourceUri: widgetUri(kind) }, 'ui/resourceUri': widgetUri(kind) });
  }
  const plain = MCP_TOOL_SPECS.find((s) => s.name === 'submit_leave_request')!;
  assert.equal(describeTool(plain)._meta, undefined);
  assert.equal(toolUiMeta('submit_leave_request'), undefined);
});

test('runToolSafely adds structuredContent only on success', async () => {
  const spec = MCP_TOOL_SPECS.find((s) => s.name === 'get_leave_balance')!;
  const structured = (_args: Record<string, unknown>, result: unknown) =>
    widgetStructuredContent('get_leave_balance', {}, result, { appUrl: 'https://app.test' });

  const ok = await runToolSafely(spec, async () => ({ ok: true, balance: { annualTotal: 22 } }), {}, structured);
  assert.deepEqual(ok.structuredContent, {
    kind: 'leave-balance',
    balance: { annualTotal: 22 },
    appUrl: 'https://app.test/dashboard',
  });
  assert.match(ok.content[0].text, /annualTotal/, 'the model still gets the JSON text');

  const failed = await runToolSafely(spec, async () => ({ ok: false, error: 'nope' }), {}, structured);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent, undefined);
});

test('team widget gets the period for each tool', () => {
  const now = new Date('2026-12-23T10:00:00Z'); // a Wednesday
  const entries = [{ name: 'Tarik', type: 'annual', startDate: '2026-12-21', endDate: '2026-12-25', status: 'approved' }];

  const week = widgetStructuredContent('get_team_on_leave_this_week', { projectId: 'p' }, { ok: true, entries }, { now });
  assert.deepEqual(week?.period, { from: '2026-12-21', to: '2026-12-27' });
  assert.equal(week?.kind, 'team-calendar');
  assert.deepEqual(week?.entries, entries);

  const today = widgetStructuredContent('get_team_on_leave_today', { projectId: 'p' }, { ok: true, entries }, { now });
  assert.deepEqual(today?.period, { from: '2026-12-23', to: '2026-12-23' });

  const range = widgetStructuredContent(
    'get_team_on_leave',
    { projectId: 'p', startDate: '2027-01-01', endDate: '2027-01-31', includePending: true },
    { ok: true, entries: [] }
  );
  assert.deepEqual(range?.period, { from: '2027-01-01', to: '2027-01-31' });
  assert.equal(range?.includePending, true);

  assert.equal(widgetStructuredContent('get_team_on_leave_today', {}, { ok: false, error: 'x' }), undefined);
});

test('request widgets link each row to its page in the app', () => {
  const mine = widgetStructuredContent(
    'list_my_requests',
    {},
    [{ id: 'r1', type: 'annual', status: 'approved', startDate: '2026-09-14', endDate: '2026-09-29', workingDays: 12, projectName: 'GC Team', projectSlug: 'gc-team' }],
    { appUrl: 'https://app.test/' }
  );
  assert.equal(mine?.mode, 'mine');
  assert.deepEqual((mine?.requests as any[])[0], {
    id: 'r1',
    type: 'annual',
    status: 'approved',
    startDate: '2026-09-14',
    endDate: '2026-09-29',
    workingDays: 12,
    projectName: 'GC Team',
    url: 'https://app.test/projects/gc-team/requests/r1',
  });

  const review = widgetStructuredContent(
    'list_pending_team_requests',
    {},
    { ok: true, requests: [{ requestId: 'r2', employeeName: 'Amir', projectName: 'GC Team', projectId: 'p', projectSlug: null, type: 'sick', startDate: '2026-12-22', endDate: '2026-12-22', workingDays: 1 }] },
    { appUrl: 'https://app.test' }
  );
  assert.equal(review?.mode, 'review');
  const row = (review?.requests as any[])[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.employeeName, 'Amir');
  assert.equal(row.url, null, 'no slug, no link');
});

test('protocol advertises MCP Apps and serves the widget resources', async () => {
  const init = (await handleMcpPayload({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, deps)).body as any;
  assert.deepEqual(init.result.capabilities.resources, { listChanged: false });
  assert.deepEqual(init.result.capabilities.extensions, { [MCP_APPS_EXTENSION]: {} });

  const list = (await handleMcpPayload({ jsonrpc: '2.0', id: 2, method: 'resources/list' }, deps)).body as any;
  assert.equal(list.result.resources.length, 3);

  const uri = widgetUri('team-calendar');
  const read = (await handleMcpPayload({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri } }, deps)).body as any;
  assert.equal(read.result.contents[0].uri, uri);
  assert.equal(read.result.contents[0].mimeType, MCP_APP_MIME_TYPE);

  const missing = (await handleMcpPayload(
    { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://other/x.html' } },
    deps
  )).body as any;
  assert.equal(missing.error.code, JSON_RPC_ERRORS.resourceNotFound);

  const templates = (await handleMcpPayload({ jsonrpc: '2.0', id: 5, method: 'resources/templates/list' }, deps)).body as any;
  assert.deepEqual(templates.result.resourceTemplates, []);
});
