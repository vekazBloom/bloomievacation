import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeCodeCommand, claudeDesktopConfig, mcpEndpointUrl } from '../src/lib/mcp/client-config';

test('endpoint URL tolerates trailing slashes', () => {
  assert.equal(mcpEndpointUrl('https://app.example.com/'), 'https://app.example.com/api/mcp');
  assert.equal(mcpEndpointUrl('https://app.example.com'), 'https://app.example.com/api/mcp');
});

test('Claude Code command uses http transport, user scope and the bearer header', () => {
  const cmd = claudeCodeCommand('https://app.example.com/api/mcp', 'bv_TOKEN');
  assert.equal(
    cmd,
    'claude mcp add --scope user --transport http bloomievacation https://app.example.com/api/mcp --header "Authorization: Bearer bv_TOKEN"'
  );
});

test('Claude Desktop config is valid JSON with the token in env, not in args', () => {
  const config = JSON.parse(claudeDesktopConfig('https://app.example.com/api/mcp', 'bv_TOKEN'));
  const server = config.mcpServers.bloomievacation;
  assert.equal(server.command, 'npx');
  assert.ok(server.args.includes('https://app.example.com/api/mcp'));
  assert.ok(!server.args.join(' ').includes('bv_TOKEN'));
  assert.equal(server.env.BLOOMIE_AUTH, 'Bearer bv_TOKEN');
});
