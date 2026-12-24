import type { AppSupabase } from '@/lib/supabase/app-client';

const READ_TIMEOUT_MS = 5_000;

/**
 * Reads a user's row. null means the row really is not there; a failed read is retried once and
 * then throws, so callers never mistake a database error for a new or non-admin user.
 */
export async function readUserProfile(supabase: AppSupabase, userId: string, columns = '*') {
  // The signal does two jobs: it limits each attempt, and it opts out of React's per-render fetch
  // deduplication, which would otherwise answer the retry with the first, failed response.
  const read = () =>
    supabase
      .from('users')
      .select(columns)
      .eq('id', userId)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS))
      .maybeSingle();

  let { data, error } = await read();
  if (error) ({ data, error } = await read());
  if (error) throw new Error(`Could not load the user profile: ${error.message}`);
  return data as any;
}

/** Creates the row on first sign-in. Never changes a row that already exists. */
export async function createMissingUserRow(
  supabase: AppSupabase,
  user: { id: string; email?: string; user_metadata?: Record<string, unknown> }
) {
  if (!user.email) return;
  const { error } = await supabase.from('users').upsert(
    {
      id: user.id,
      email: user.email,
      name: (user.user_metadata?.name as string) || user.email.split('@')[0],
    },
    { onConflict: 'id', ignoreDuplicates: true }
  );
  if (error) throw new Error(`Could not create the user profile: ${error.message}`);
}
