import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { GET } from '../src/app/api/cron/year-reset/route';

async function status(query: string, headers: Record<string, string> = {}) {
  process.env.CRON_SECRET = 'test-secret';
  return (await GET(new NextRequest(`http://localhost/api/cron/year-reset${query}`, { headers }))).status;
}
const auth = { authorization: 'Bearer test-secret' };

test('the reset needs the cron secret', async () => {
  assert.equal(await status('?dryRun=1'), 401);
  assert.equal(await status('?dryRun=1', { authorization: 'Bearer wrong' }), 401);
});

test('another date is only for previews, and has to be a real one', async () => {
  assert.equal(await status('?date=2027-07-01', auth), 400);
  assert.equal(await status('?dryRun=1&date=2027-02-31', auth), 400);
  assert.equal(await status('?dryRun=1&date=soon', auth), 400);
});
