import assert from 'node:assert/strict';
import test from 'node:test';
import { MCP_TOOL_SPECS as MCP_TOOL_CATALOG, runToolSafely, specsForTiers as toolsForTiers } from '../src/lib/mcp/catalog';
import type { ToolTier } from '../src/lib/bot/user-context';

const tiers = (...names: ToolTier[]) => new Set<ToolTier>(names);
const names = (list: Array<{ name: string }>) => list.map((t) => t.name);

test('tool names are unique and every tool has a description, schema and annotations', () => {
  const all = names(MCP_TOOL_CATALOG);
  assert.equal(new Set(all).size, all.length);
  for (const tool of MCP_TOOL_CATALOG) {
    assert.ok(tool.description.length > 20, tool.name);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', tool.name);
  }
});

test('no bot-only preview tool leaks out except the read-only leave preview', () => {
  const previews = names(MCP_TOOL_CATALOG).filter((n) => n.startsWith('preview_'));
  assert.deepEqual(previews, ['preview_leave_request']);
});

test('employees get no reviewer, admin or Jira tools', () => {
  const employee = names(toolsForTiers(tiers('base', 'team')));
  assert.ok(employee.includes('submit_leave_request'));
  assert.ok(employee.includes('cancel_leave_request'));
  assert.ok(employee.includes('get_team_on_leave'));
  for (const forbidden of ['review_leave_request', 'list_pending_team_requests', 'invite_user', 'get_jira_config']) {
    assert.ok(!employee.includes(forbidden), forbidden);
  }
});

test('leads can review, admins can invite, system admins see Jira', () => {
  assert.ok(names(toolsForTiers(tiers('base', 'team', 'lead'))).includes('review_leave_request'));
  assert.ok(names(toolsForTiers(tiers('base', 'team', 'admin'))).includes('invite_user'));
  assert.ok(names(toolsForTiers(tiers('base', 'team', 'admin', 'system'))).includes('get_jira_sprint_analytics'));
});

test('write tools are not marked read-only; reads are', () => {
  const writes = ['submit_leave_request', 'review_leave_request', 'cancel_leave_request', 'set_carry_over_decision'];
  for (const tool of MCP_TOOL_CATALOG) {
    assert.equal(tool.annotations?.readOnlyHint, !writes.includes(tool.name) && !tool.name.startsWith('set_') && !['mark_notifications_read', 'invite_user'].includes(tool.name), tool.name);
  }
});

test('date arguments carry an ISO date pattern', () => {
  const submit = MCP_TOOL_CATALOG.find((t) => t.name === 'submit_leave_request')!;
  assert.equal(submit.inputSchema.properties?.startDate.pattern, '^\\d{4}-\\d{2}-\\d{2}$');
});

test('invalid arguments are returned as a tool error without touching the database', async () => {
  const submit = MCP_TOOL_CATALOG.find((t) => t.name === 'submit_leave_request')!;
  let ran = false;
  const result = await runToolSafely(
    submit,
    async () => {
      ran = true;
    },
    { projectId: 'p1', type: 'annual', startDate: '2027/01/04' }
  );
  assert.equal(ran, false);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /"endDate" is required/);
  assert.match(result.content[0].text, /"startDate" has the wrong format/);
});

test('tool failures and exceptions become isError results', async () => {
  const spec = MCP_TOOL_CATALOG.find((t) => t.name === 'cancel_leave_request')!;
  const failed = await runToolSafely(spec, async () => ({ ok: false, error: 'Zahtjev nije pronađen.', status: 404 }), {
    requestId: 'r1',
  });
  assert.deepEqual(failed, { content: [{ type: 'text', text: 'Zahtjev nije pronađen.' }], isError: true });

  const originalError = console.error;
  console.error = () => {};
  try {
    const thrown = await runToolSafely(spec, async () => {
      throw new Error('boom');
    }, { requestId: 'r1' });
    assert.equal(thrown.isError, true);
    assert.ok(!thrown.content[0].text.includes('boom'));
  } finally {
    console.error = originalError;
  }

  const ok = await runToolSafely(spec, async () => ({ ok: true, message: 'done' }), { requestId: 'r1' });
  assert.equal(ok.isError, undefined);
  assert.match(ok.content[0].text, /done/);
});
