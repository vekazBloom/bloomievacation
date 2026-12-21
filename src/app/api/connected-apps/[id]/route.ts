import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/projects/access';
import { disconnectConnectedApp } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** "Disconnect": revokes the grant and all its tokens. The client must ask the user to sign in again. */
export async function DELETE(_request: Request, { params }: { params: { id: string } }) {
  const { user } = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!/^[0-9a-f-]{36}$/i.test(params.id)) {
    return NextResponse.json({ error: 'Connection not found' }, { status: 404 });
  }

  try {
    const disconnected = await disconnectConnectedApp(createSupabaseOAuthStore(), user.id, params.id);
    if (!disconnected) return NextResponse.json({ error: 'Connection not found' }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[oauth] disconnect failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Could not disconnect. Try again.' }, { status: 500 });
  }
}
