import { timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  BroadcastError,
  deliverBroadcast,
  finalizeBroadcastStatus,
  isPaymentIssueError,
  isRateLimitError,
} from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';

export interface DueBroadcastDispatchSummary {
  dueCount: number;
  startedIds: string[];
  skippedIds: string[];
  failedIds: string[];
}

/**
 * Validate a scheduled send timestamp and ensure it is strictly in the future.
 */
export function parseScheduledAt(raw: unknown, now: Date = new Date()): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new BroadcastError(
      'invalid_schedule',
      'Scheduled date and time are required.',
      400,
    );
  }
  const parsed = new Date(raw.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new BroadcastError(
      'invalid_schedule',
      'Invalid scheduled date/time.',
      400,
    );
  }
  if (parsed.getTime() <= now.getTime()) {
    throw new BroadcastError(
      'invalid_schedule',
      'Scheduled date and time must be in the future.',
      400,
    );
  }
  return parsed.toISOString();
}

/**
 * Constant-time check for either `AUTOMATION_CRON_SECRET` (`x-cron-secret`)
 * or Vercel's `CRON_SECRET` (`Authorization: Bearer <secret>`).
 */
export function isBroadcastCronAuthorized(request: Request): {
  ok: boolean;
  configured: boolean;
} {
  const automationSecret = process.env.AUTOMATION_CRON_SECRET?.trim();
  const vercelCronSecret = process.env.CRON_SECRET?.trim();
  if (!automationSecret && !vercelCronSecret) {
    return { ok: false, configured: false };
  }

  const checkSecret = (supplied: string, expected: string | undefined) => {
    if (!expected) return false;
    const a = Buffer.from(supplied);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const headerSecret = request.headers.get('x-cron-secret') ?? '';
  const authHeader = (request.headers.get('authorization') ?? '')
    .replace(/^\s*bearer\s+/i, '')
    .trim();

  const ok =
    checkSecret(headerSecret, automationSecret) ||
    checkSecret(authHeader, vercelCronSecret);
  return { ok, configured: true };
}

async function hasRecentRateLimitPause(
  admin: SupabaseClient,
  broadcastId: string,
  now: Date,
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
  const { data, error } = await admin
    .from('broadcast_recipients')
    .select('error_message')
    .eq('broadcast_id', broadcastId)
    .eq('status', 'failed')
    .gte('sent_at', cutoff)
    .limit(20);
  if (error || !Array.isArray(data)) return false;
  let rateLimited = 0;
  let paymentIssue = 0;
  for (const row of data as Array<{ error_message?: string | null }>) {
    if (isPaymentIssueError(row?.error_message)) paymentIssue += 1;
    else if (isRateLimitError(row?.error_message)) rateLimited += 1;
  }
  return rateLimited >= 5 || paymentIssue >= 3;
}

/**
 * Claim and dispatch all scheduled broadcasts whose `scheduled_at <= now`.
 * When `continueSending` is true, also resumes unlocked `'sending'`
 * campaigns in safe server chunks unless Meta recently rate-limited them.
 * When `scheduleBackground` is supplied (e.g. Next's `after()`), the HTTP
 * handler returns fast while recipient fan-out finishes server-side; without
 * it, delivery runs inline (useful for tests or CLI scripts).
 */
export async function dispatchDueBroadcasts(
  admin: SupabaseClient,
  options: {
    accountId?: string;
    limit?: number;
    now?: Date;
    continueSending?: boolean;
    scheduleBackground?: (task: () => Promise<void>) => void;
  } = {},
): Promise<DueBroadcastDispatchSummary> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 10;

  let query = admin
    .from('broadcasts')
    .select('id, account_id')
    .eq('status', 'scheduled')
    .lte('scheduled_at', now.toISOString())
    .order('scheduled_at', { ascending: true })
    .limit(limit);

  if (options.accountId) {
    query = query.eq('account_id', options.accountId);
  }

  const { data: dueRows, error } = await query;
  if (error) {
    throw new BroadcastError('internal', error.message, 500);
  }

  let rows = (dueRows ?? []) as Array<{ id: string; account_id: string }>;

  if (options.continueSending && rows.length < limit) {
    let sendingQuery = admin
      .from('broadcasts')
      .select('id, account_id')
      .eq('status', 'sending')
      .is('delivery_locked_at', null)
      .is('delivery_lease_until', null)
      .order('updated_at', { ascending: true })
      .limit(limit - rows.length);

    if (options.accountId) {
      sendingQuery = sendingQuery.eq('account_id', options.accountId);
    }

    const { data: sendingRows } = await sendingQuery;
    if (Array.isArray(sendingRows) && sendingRows.length > 0) {
      const seen = new Set(rows.map((r) => r.id));
      for (const candidate of sendingRows as Array<{ id: string; account_id: string }>) {
        if (seen.has(candidate.id)) continue;
        if (await hasRecentRateLimitPause(admin, candidate.id, now)) continue;
        seen.add(candidate.id);
        rows = [...rows, candidate];
      }
    }
  }

  const startedIds: string[] = [];
  const skippedIds: string[] = [];
  const failedIds: string[] = [];

  for (const row of rows) {
    const claimed = await claimBroadcastDelivery(
      admin,
      row.account_id,
      row.id,
      now,
    );
    if (!claimed) {
      skippedIds.push(row.id);
      continue;
    }

    try {
      const { plan } = await planBroadcastResume(
        admin,
        row.account_id,
        row.id,
        'pending',
      );
      await markBroadcastSending(admin, row.id);

      const runDelivery = async () => {
        try {
          await deliverBroadcast(admin, plan);
        } catch (err) {
          console.error(
            '[broadcast-schedule] delivery failed:',
            err instanceof Error ? err.message : err,
          );
          await finalizeBroadcastStatus(admin, row.id).catch(() => {});
        } finally {
          await releaseBroadcastDelivery(admin, row.id);
        }
      };

      if (options.scheduleBackground) {
        options.scheduleBackground(runDelivery);
      } else {
        await runDelivery();
      }
      startedIds.push(row.id);
    } catch (err) {
      if (err instanceof BroadcastError && err.code === 'nothing_to_resume') {
        await finalizeBroadcastStatus(admin, row.id).catch(() => {});
        await releaseBroadcastDelivery(admin, row.id);
        failedIds.push(row.id);
        continue;
      }

      console.error(
        '[broadcast-schedule] planning failed for scheduled broadcast:',
        row.id,
        err instanceof Error ? err.message : err,
      );
      await admin
        .from('broadcasts')
        .update({ status: 'failed', updated_at: new Date().toISOString() })
        .eq('id', row.id);
      await releaseBroadcastDelivery(admin, row.id);
      failedIds.push(row.id);
    }
  }

  return {
    dueCount: rows.length,
    startedIds,
    skippedIds,
    failedIds,
  };
}
