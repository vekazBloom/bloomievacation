import { NextRequest, NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron/auth';
import { purgeExpiredOAuthData } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Daily cleanup of the OAuth tables: expired authorization codes, ended tokens, clients that never
 * got a grant, and old registration addresses (retention in OAUTH_RETENTION, src/lib/oauth/config.ts).
 * Safe to run more often: it only deletes what is past its retention.
 */
export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const deleted = await purgeExpiredOAuthData(createSupabaseOAuthStore());
    return NextResponse.json({ ok: true, ...deleted });
  } catch (error) {
    console.error('[cron] oauth cleanup failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'OAuth cleanup failed' }, { status: 500 });
  }
}

/** Vercel Cron calls GET with the same `Authorization: Bearer <CRON_SECRET>` header. */
export const GET = POST;
