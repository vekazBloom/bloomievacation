import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser } from '@/lib/projects/access';
import { createServiceClient } from '@/lib/supabase/server';
import {
  API_TOKEN_EXPIRY_OPTIONS,
  expiresAtFromDays,
  generateApiToken,
  MAX_ACTIVE_TOKENS_PER_USER,
} from '@/lib/mcp/tokens';

export const dynamic = 'force-dynamic';

const TOKEN_COLUMNS = 'id, name, token_prefix, created_at, last_used_at, expires_at';

const createSchema = z.object({
  name: z.string().trim().min(1, 'Give the token a name.').max(80),
  expiresInDays: z
    .number()
    .refine((days) => (API_TOKEN_EXPIRY_OPTIONS as readonly number[]).includes(days), 'Unsupported expiry.')
    .nullable()
    .default(90),
});

function activeTokensQuery(userId: string) {
  return createServiceClient()
    .from('api_tokens')
    .select(TOKEN_COLUMNS)
    .eq('user_id', userId)
    .is('revoked_at', null)
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
}

export async function GET() {
  const { user } = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const { data, error } = await activeTokensQuery(user.id).order('created_at', { ascending: false });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ tokens: data ?? [] });
}

export async function POST(request: NextRequest) {
  const { user } = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid payload' }, { status: 400 });
  }

  const { data: existing, error: countError } = await activeTokensQuery(user.id);
  if (countError) return NextResponse.json({ error: countError.message }, { status: 500 });
  if ((existing?.length ?? 0) >= MAX_ACTIVE_TOKENS_PER_USER) {
    return NextResponse.json(
      { error: `You can have at most ${MAX_ACTIVE_TOKENS_PER_USER} active tokens. Revoke one first.` },
      { status: 409 }
    );
  }

  const { token, hash, displayPrefix } = generateApiToken();
  const { data, error } = await createServiceClient()
    .from('api_tokens')
    .insert({
      user_id: user.id,
      name: parsed.data.name,
      token_hash: hash,
      token_prefix: displayPrefix,
      expires_at: expiresAtFromDays(parsed.data.expiresInDays),
    })
    .select(TOKEN_COLUMNS)
    .single();

  if (error) {
    const missingTable = error.code === '42P01' || /api_tokens/.test(error.message ?? '');
    return NextResponse.json(
      {
        error: missingTable
          ? 'The api_tokens table is missing. Run migration 035_api_tokens.sql in Supabase.'
          : error.message,
      },
      { status: missingTable ? 503 : 500 }
    );
  }

  // The plaintext token is returned exactly once and never stored.
  return NextResponse.json({ token, record: data }, { status: 201 });
}
