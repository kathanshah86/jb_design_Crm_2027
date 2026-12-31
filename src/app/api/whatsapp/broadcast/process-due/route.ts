import { NextResponse, after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { dispatchDueBroadcasts } from '@/lib/whatsapp/broadcast-schedule';

export const maxDuration = 300;

/**
 * Authenticated in-CRM endpoint called by open agent/owner tabs to dispatch
 * any scheduled broadcasts on this account whose `scheduled_at` has arrived.
 * Uses the same atomic delivery lock as `/api/whatsapp/broadcast/cron` so
 * concurrent browser tabs and cron runs never double-send.
 */
export async function POST() {
  try {
    const { accountId } = await requireRole('agent');
    const admin = supabaseAdmin();
    const summary = await dispatchDueBroadcasts(admin, {
      accountId,
      limit: 5,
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
    return toErrorResponse(error);
  }
}
