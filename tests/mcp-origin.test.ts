import assert from 'node:assert/strict';
import test from 'node:test';
import { isAllowedMcpOrigin, mcpCorsHeaders } from '../src/lib/mcp/origin';

const SELF = 'https://bloomievacation.vercel.app';
const NO_ENV = {};

test('requests without Origin (Claude Code, mcp-remote) are allowed', () => {
  assert.equal(isAllowedMcpOrigin(null, SELF, NO_ENV), true);
});

test('claude.ai and claude.com may call the connector', () => {
  assert.equal(isAllowedMcpOrigin('https://claude.ai', SELF, NO_ENV), true);
  assert.equal(isAllowedMcpOrigin('https://claude.com', SELF, NO_ENV), true);
});

test('the app itself and configured origins are allowed, others refused', () => {
  assert.equal(isAllowedMcpOrigin(SELF, SELF, NO_ENV), true);
  assert.equal(isAllowedMcpOrigin('https://evil.example', SELF, NO_ENV), false);
  assert.equal(isAllowedMcpOrigin('https://claude.ai.evil.example', SELF, NO_ENV), false);
  assert.equal(isAllowedMcpOrigin('http://claude.ai', SELF, NO_ENV), false);
  const env = { APP_URL: 'bloomie.example.com/', MCP_ALLOWED_ORIGINS: ' http://localhost:6274 , not a url,' };
  assert.equal(isAllowedMcpOrigin('https://bloomie.example.com', SELF, env), true);
  assert.equal(isAllowedMcpOrigin('http://localhost:6274', SELF, env), true);
  assert.equal(isAllowedMcpOrigin('http://localhost:9999', SELF, env), false);
});

test('CORS headers only for allowed browser origins, exposing WWW-Authenticate', () => {
  const headers = mcpCorsHeaders('https://claude.ai', SELF);
  assert.equal(headers['Access-Control-Allow-Origin'], 'https://claude.ai');
  assert.match(headers['Access-Control-Expose-Headers'], /WWW-Authenticate/);
  assert.match(headers['Access-Control-Allow-Headers'], /Authorization/);
  assert.equal(headers.Vary, 'Origin');
  assert.deepEqual(mcpCorsHeaders('https://evil.example', SELF), {});
  assert.deepEqual(mcpCorsHeaders(null, SELF), {});
});
