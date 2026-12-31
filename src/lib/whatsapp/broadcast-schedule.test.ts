import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({
  claimBroadcastDelivery: vi.fn(),
  planBroadcastResume: vi.fn(),
  markBroadcastSending: vi.fn(),
  releaseBroadcastDelivery: vi.fn(),
  deliverBroadcast: vi.fn(),
  finalizeBroadcastStatus: vi.fn(),
}));

vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  claimBroadcastDelivery: mocks.claimBroadcastDelivery,
  planBroadcastResume: mocks.planBroadcastResume,
  markBroadcastSending: mocks.markBroadcastSending,
  releaseBroadcastDelivery: mocks.releaseBroadcastDelivery,
}));

vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  deliverBroadcast: mocks.deliverBroadcast,
  finalizeBroadcastStatus: mocks.finalizeBroadcastStatus,
}));

import { BroadcastError } from './broadcast-core';
import {
  dispatchDueBroadcasts,
  isBroadcastCronAuthorized,
  parseScheduledAt,
} from './broadcast-schedule';

function makeDueAdminDb(dueRows: Array<{ id: string; account_id: string }>) {
  const statusUpdates: Array<{ id: string; status: string }> = [];
  const db = {
    from: vi.fn(() => {
      let pendingUpdate: { status?: string } | null = null;
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn((col: string, val: unknown) => {
          if (pendingUpdate && col === 'id') {
            statusUpdates.push({
              id: String(val),
              status: String(pendingUpdate.status),
            });
          }
          return chain;
        }),
        lte: vi.fn(() => chain),
        order: vi.fn(() => chain),
        limit: vi.fn(async () => ({ data: dueRows, error: null })),
        update: vi.fn((patch: { status?: string }) => {
          pendingUpdate = patch;
          return chain;
        }),
        then: (resolve: (v: { error: null }) => unknown) =>
          resolve({ error: null }),
      };
      return chain;
    }),
  } as unknown as SupabaseClient;

  return { db, statusUpdates };
}

describe('broadcast scheduling helpers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('validates future scheduled_at timestamps', () => {
    const now = new Date('2026-12-31T10:00:00.000Z');
    expect(parseScheduledAt('2026-12-31T11:30:00.000Z', now)).toBe(
      '2026-12-31T11:30:00.000Z',
    );

    expect(() => parseScheduledAt('', now)).toThrow(BroadcastError);
    expect(() => parseScheduledAt('not-a-date', now)).toThrow(BroadcastError);
    expect(() => parseScheduledAt('2026-12-31T09:59:00.000Z', now)).toThrow(
      /in the future/,
    );
  });

  it('checks cron secret via x-cron-secret or Authorization Bearer', () => {
    expect(
      isBroadcastCronAuthorized(new Request('https://app.test/api/cron')),
    ).toEqual({ ok: false, configured: false });

    vi.stubEnv('AUTOMATION_CRON_SECRET', 'auto_secret_123');
    vi.stubEnv('CRON_SECRET', 'vercel_secret_456');

    expect(
      isBroadcastCronAuthorized(
        new Request('https://app.test/api/cron', {
          headers: { 'x-cron-secret': 'auto_secret_123' },
        }),
      ),
    ).toEqual({ ok: true, configured: true });

    expect(
      isBroadcastCronAuthorized(
        new Request('https://app.test/api/cron', {
          headers: { authorization: 'Bearer vercel_secret_456' },
        }),
      ),
    ).toEqual({ ok: true, configured: true });

    expect(
      isBroadcastCronAuthorized(
        new Request('https://app.test/api/cron', {
          headers: { 'x-cron-secret': 'wrong' },
        }),
      ),
    ).toEqual({ ok: false, configured: true });
  });

  it('claims and delivers due scheduled broadcasts, skipping locked rows and failing broken plans', async () => {
    const { db, statusUpdates } = makeDueAdminDb([
      { id: 'bc-due', account_id: 'acct-1' },
      { id: 'bc-locked', account_id: 'acct-1' },
      { id: 'bc-broken', account_id: 'acct-2' },
    ]);

    mocks.claimBroadcastDelivery
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    mocks.planBroadcastResume
      .mockResolvedValueOnce({
        plan: { broadcastId: 'bc-due', planned: [] },
        remaining: 0,
        unsendable: 0,
      })
      .mockRejectedValueOnce(
        new BroadcastError('whatsapp_not_configured', 'No config', 400),
      );

    mocks.markBroadcastSending.mockResolvedValue(undefined);
    mocks.deliverBroadcast.mockResolvedValue(undefined);
    mocks.releaseBroadcastDelivery.mockResolvedValue(undefined);

    const summary = await dispatchDueBroadcasts(db, {
      now: new Date('2026-12-31T12:00:00Z'),
    });

    expect(summary).toEqual({
      dueCount: 3,
      startedIds: ['bc-due'],
      skippedIds: ['bc-locked'],
      failedIds: ['bc-broken'],
    });
    expect(mocks.markBroadcastSending).toHaveBeenCalledWith(db, 'bc-due');
    expect(mocks.deliverBroadcast).toHaveBeenCalledTimes(1);
    expect(mocks.releaseBroadcastDelivery).toHaveBeenCalledWith(db, 'bc-due');
    expect(mocks.releaseBroadcastDelivery).toHaveBeenCalledWith(db, 'bc-broken');
    expect(statusUpdates).toContainEqual({ id: 'bc-broken', status: 'failed' });
  });

  it('continues unlocked sending campaigns when continueSending is enabled and no rate limit paused them', async () => {
    const db = {
      from: vi.fn((table: string) => {
        let eqStatus: string | null = null;
        const chain: Record<string, unknown> = {
          select: vi.fn(() => chain),
          eq: vi.fn((col: string, val: unknown) => {
            if (col === 'status') eqStatus = String(val);
            return chain;
          }),
          lte: vi.fn(() => chain),
          gte: vi.fn(() => chain),
          is: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(async () => {
            if (table === 'broadcasts' && eqStatus === 'sending') {
              return { data: [{ id: 'bc-cont', account_id: 'acct-1' }], error: null };
            }
            return { data: [], error: null };
          }),
          update: vi.fn(() => chain),
          then: (resolve: (v: { error: null }) => unknown) => resolve({ error: null }),
        };
        return chain;
      }),
    } as unknown as SupabaseClient;

    mocks.claimBroadcastDelivery.mockResolvedValueOnce(true);
    mocks.planBroadcastResume.mockResolvedValueOnce({
      plan: { broadcastId: 'bc-cont', planned: [] },
      remaining: 0,
      unsendable: 0,
    });
    mocks.markBroadcastSending.mockResolvedValue(undefined);
    mocks.deliverBroadcast.mockResolvedValue(undefined);
    mocks.releaseBroadcastDelivery.mockResolvedValue(undefined);

    const summary = await dispatchDueBroadcasts(db, {
      now: new Date('2026-12-31T12:00:00Z'),
      continueSending: true,
    });

    expect(summary.startedIds).toEqual(['bc-cont']);
  });
});
