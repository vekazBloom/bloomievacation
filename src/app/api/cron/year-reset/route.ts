import { NextRequest, NextResponse } from 'next/server';
import { isoDate } from '@/lib/carry-over/schedule';
import { runYearReset } from '@/lib/carry-over/year-reset';
import { isAuthorizedCronRequest } from '@/lib/cron/auth';
import { createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Daily: opens new annual funds and closes the old year where the project's date has come.
 * `?dryRun=1` only reports what would change, and may take `&date=YYYY-MM-DD` to look ahead.
 * Answers 500 when a project could not be processed, so a failed run shows up as failed.
 */
export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const dryRun = request.nextUrl.searchParams.get('dryRun') === '1';
  const date = request.nextUrl.searchParams.get('date');
  if (date !== null && !dryRun) {
    return NextResponse.json({ error: 'date is only allowed with dryRun=1' }, { status: 400 });
  }
  const parsed = new Date(date ? `${date}T00:00:00Z` : Date.now());
  if (Number.isNaN(parsed.getTime()) || (date && isoDate(parsed) !== date)) {
    return NextResponse.json({ error: 'date must be YYYY-MM-DD' }, { status: 400 });
  }

  try {
    const result = await runYearReset(createServiceClient(), { today: isoDate(parsed), dryRun });
    if (!result.ok) console.error('[cron] year reset incomplete', JSON.stringify(result.steps));
    return NextResponse.json(result, { status: result.ok ? 200 : 500 });
  } catch (error) {
    console.error('[cron] year reset failed', error);
    return NextResponse.json({ error: 'Year reset failed' }, { status: 500 });
  }
}

/** Vercel Cron calls GET with the same `Authorization: Bearer <CRON_SECRET>` header. */
export const GET = POST;
