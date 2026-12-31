import { NextResponse, after } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import {
  dispatchDueBroadcasts,
  isBroadcastCronAuthorized,
} from '@/lib/whatsapp/broadcast-schedule';

export const maxDuration = 300;

/**
 * Drain due scheduled WhatsApp broadcasts (`status = 'scheduled'` and
 * `scheduled_at <= NOW()`). Triggered periodically by an external cron /
 * Vercel Cron using `x-cron-secret: <AUTOMATION_CRON_SECRET>` or
 * `Authorization: Bearer <CRON_SECRET>`.
 */
export async function GET(request: Request) {
  const auth = isBroadcastCronAuthorized(request);
  if (!auth.configured) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  if (!auth.ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const admin = supabaseAdmin();
    const summary = await dispatchDueBroadcasts(admin, {
      limit: 10,
      continueSending: true,
      scheduleBackground: (task) => after(task),
    });
    return NextResponse.json({ ok: true, ...summary });
  } catch (error) {
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error('[broadcast-cron] unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to process scheduled broadcasts.' },
      { status: 500 },
    );
  }
}
