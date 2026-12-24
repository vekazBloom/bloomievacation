import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  fetchWithTimeout,
  RequestTimeoutError,
  retryDelayMs,
} from '../src/lib/http/fetch-with-timeout';

async function withServer(handler: RequestListener, run: (url: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const options = { timeoutMs: 150, timeoutMessage: 'too slow' };
const isTimeout = (error: unknown) =>
  error instanceof RequestTimeoutError && error.message === 'too slow';

test('times out when the service never answers', async () => {
  await withServer(() => {}, async (url) => {
    await assert.rejects(fetchWithTimeout(url, {}, options), isTimeout);
  });
});

test('times out when the body stalls after the headers', async () => {
  await withServer((_req, res) => {
    res.writeHead(200);
    res.write('{"partial":');
  }, async (url) => {
    await assert.rejects(fetchWithTimeout(url, {}, options), isTimeout);
  });
});

test('returns status, headers and body, including an empty 204', async () => {
  await withServer((req, res) => {
    if (req.url === '/empty') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(400, { 'x-test': 'yes' }).end('{"error":"bad"}');
  }, async (url) => {
    const response = await fetchWithTimeout(url, {}, options);
    assert.equal(response.status, 400);
    assert.equal(response.ok, false);
    assert.equal(response.headers.get('x-test'), 'yes');
    assert.deepEqual(await response.json(), { error: 'bad' });
    assert.equal((await fetchWithTimeout(`${url}/empty`, {}, options)).status, 204);
  });
});

test('retries a rate-limited request only when asked to', async () => {
  let calls = 0;
  const handler: RequestListener = (_req, res) => {
    calls += 1;
    if (calls === 1) res.writeHead(429, { 'retry-after': '0' }).end();
    else res.writeHead(200).end('ok');
  };
  await withServer(handler, async (url) => {
    assert.equal((await fetchWithTimeout(url, {}, options)).status, 429);
    assert.equal(calls, 1);
    calls = 0;
    assert.equal((await fetchWithTimeout(url, {}, { ...options, retries: 2 })).status, 200);
    assert.equal(calls, 2);
  });
});

test('retry delay follows Retry-After, else backs off, and is capped', () => {
  assert.equal(retryDelayMs('2', 0), 2000);
  assert.equal(retryDelayMs('600', 0), 5000);
  assert.equal(retryDelayMs(null, 0), 500);
  assert.equal(retryDelayMs(null, 1), 1000);
  assert.equal(retryDelayMs('Wed, 21 Oct 2026 07:28:00 GMT', 1), 1000);
});
