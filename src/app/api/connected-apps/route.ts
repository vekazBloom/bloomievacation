import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/projects/access';
import { listConnectedApps } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** The signed-in user's OAuth connections (claude.ai / Claude Desktop connectors) that are still live. */
export async function GET() {
  const { user } = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  try {
    const apps = await listConnectedApps(createSupabaseOAuthStore(), user.id);
    return NextResponse.json({ apps });
  } catch (error) {
    console.error('[oauth] list connected apps failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Could not load connected apps.' }, { status: 500 });
  }
}
