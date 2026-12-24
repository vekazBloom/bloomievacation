import assert from 'node:assert/strict';
import test from 'node:test';
import { createMissingUserRow, readUserProfile } from '../src/lib/auth/profile';
import type { AppSupabase } from '../src/lib/supabase/app-client';

type Result = { data: unknown; error: { message: string } | null };

function fakeDb(results: Result[]) {
  const state = { reads: 0, upserts: [] as unknown[][] };
  const db = {
    from: () => ({
      select: () => ({
        eq: () => ({
          abortSignal: () => ({
            maybeSingle: async () => results[Math.min(state.reads++, results.length - 1)],
          }),
        }),
      }),
      upsert: async (...args: unknown[]) => {
        state.upserts.push(args);
        return { error: null };
      },
    }),
  } as unknown as AppSupabase;
  return { db, state };
}

const failed: Result = { data: null, error: { message: 'connection reset' } };

test('a missing user row is null, not an error', async () => {
  const { db, state } = fakeDb([{ data: null, error: null }]);
  assert.equal(await readUserProfile(db, 'u1'), null);
  assert.equal(state.reads, 1);
});

test('one failed read is retried', async () => {
  const { db, state } = fakeDb([failed, { data: { id: 'u1', is_system_admin: true }, error: null }]);
  assert.deepEqual(await readUserProfile(db, 'u1'), { id: 'u1', is_system_admin: true });
  assert.equal(state.reads, 2);
});

test('a read that keeps failing throws instead of looking like a missing user', async () => {
  const { db } = fakeDb([failed]);
  await assert.rejects(readUserProfile(db, 'u1'), /connection reset/);
});

test('creating the row never overwrites an existing one', async () => {
  const { db, state } = fakeDb([]);
  await createMissingUserRow(db, { id: 'u1', email: 'ana@example.com' });
  assert.deepEqual(state.upserts, [
    [
      { id: 'u1', email: 'ana@example.com', name: 'ana' },
      { onConflict: 'id', ignoreDuplicates: true },
    ],
  ]);
});
