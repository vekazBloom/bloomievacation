import assert from 'node:assert/strict';
import test from 'node:test';
import { runInBackground } from '../src/lib/background';

test('background work does not block the caller, and a failure is logged, not thrown', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let finished = false;
  runInBackground('slow', async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    finished = true;
  });
  runInBackground('broken', async () => {
    throw new Error('mail down');
  });
  assert.equal(finished, false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(finished, true);
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0].arguments[0]), /broken/);
});
