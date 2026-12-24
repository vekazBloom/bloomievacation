import { NextRequest, NextResponse } from 'next/server';
import { sendCarryOverWarnings } from '@/lib/carry-over/warnings';
import { isAuthorizedCronRequest } from '@/lib/cron/auth';
import { createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const service = createServiceClient();
  const result = await sendCarryOverWarnings(service);
  return NextResponse.json(result);
}

/** Vercel Cron calls GET with the same `Authorization: Bearer <CRON_SECRET>` header. */
export const GET = POST;
