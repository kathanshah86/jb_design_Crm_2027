import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createBroadcast,
  deliverBroadcast,
  finalizeBroadcastStatus,
  isRateLimitError,
  BroadcastError,
} from './broadcast-core';
import * as metaApi from '@/lib/whatsapp/meta-api';

// Contact resolution and token decryption are exercised elsewhere — stub
// them so these tests focus on the persistence boundary.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as SupabaseClient;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

// Build a Supabase-shaped mock that gets createBroadcast past its config +
// template lookups and into persistence. `rpcResult` is what the atomic
// create_broadcast_with_recipients RPC returns.
function makeDb(rpcResult: { data: unknown; error: unknown }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    // Incremented if the OLD non-atomic path (a direct broadcasts /
    // broadcast_recipients insert) is ever reached — it must not be.
    usedDirectInsert: 0,
  };
  const database = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { phone_number_id: 'pn-1', access_token: 'enc' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return chain;
      }
      if (table === 'broadcasts' || table === 'broadcast_recipients') {
        calls.usedDirectInsert++;
        return {
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: 'orphan' }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      calls.rpc.push({ name, args });
      return Promise.resolve(rpcResult);
    },
  } as unknown as SupabaseClient;
  return { db: database, calls };
}

describe('createBroadcast recipient validation (#586)', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' }, // US national → Meta would read +41 (Switzerland)
        { to: '14155550123' }, // country code but no + — indistinguishable
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('counts recipients that resolve to an already-listed contact as duplicates', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123', params: ['first'] },
        { to: '+1 415 555 0123', params: ['second'] },
        { to: 'invalid' },
      ],
    });

    expect(plan.rejected).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['first'] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls.rpc).toHaveLength(0);
  });
});

describe('createBroadcast atomicity (#370)', () => {
  it('creates parent + recipients through the atomic RPC, never a bare parent insert', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(calls.rpc).toHaveLength(1);
    expect(calls.rpc[0].name).toBe('create_broadcast_with_recipients');
    expect(calls.usedDirectInsert).toBe(0);
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('sends one params array per contact, even for a single-variable template', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });

    const args = calls.rpc[0].args as {
      p_contact_ids: string[];
      p_template_params: unknown;
    };
    expect(args.p_contact_ids).toEqual(['c1']);
    expect(args.p_template_params).toEqual([['Ann']]);
  });

  it('throws and leaves no orphaned parent when the atomic create fails', async () => {
    const { db, calls } = makeDb({
      data: null,
      error: { message: 'recipient insert failed' },
    });

    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toBeInstanceOf(BroadcastError);

    // The RPC was the only persistence attempt; because it runs both
    // inserts in a single transaction, its failure rolls the parent back —
    // there is no separate parent insert that could survive as an orphan.
    expect(calls.rpc).toHaveLength(1);
    expect(calls.usedDirectInsert).toBe(0);
  });
});

// ============================================================
// Terminal status (#472). Derived from the recipient rows, not from a
// counter local to one delivery pass — a resume only sends the
// leftovers, so "nothing sent this pass" must not condemn a campaign
// that already delivered hundreds.
// ============================================================

function statusDb(
  counts: Record<string, number>,
  total: number,
  writes: { update?: Record<string, unknown> },
) {
  return {
    from(table: string) {
      let status: string | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          if (col === 'status') status = val as string;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'broadcasts') writes.update = row;
          return b;
        },
        then: (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({
            count: status === null ? total : (counts[status] ?? 0),
            error: null,
          }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(statusDb({ pending: 25 }, 1025, writes), 'b-1');
    // No write at all — the UI keeps offering Resume.
    expect(writes.update).toBeUndefined();
  });

  it('marks a fully-failed broadcast failed', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 10 }, 10, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('failed');
  });

  it('marks a partially-failed broadcast sent', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 3 }, 10, writes),
      'b-1',
    );
    // 7 people got the message; failed_count carries the other 3.
    expect(writes.update?.status).toBe('sent');
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    // 800 delivered on the original pass, the 200-recipient resume all
    // failed. Pre-fix this wrote 'failed' off a pass-local counter.
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 200 }, 1000, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('sent');
  });
});

describe('deliverBroadcast safeguards', () => {
  it('recognizes Meta rate limit error messages', () => {
    expect(isRateLimitError('[130429] Rate limit hit: too many messages')).toBe(true);
    expect(isRateLimitError('[131026] Message Undeliverable')).toBe(false);
    expect(isRateLimitError(null)).toBe(false);
  });

  it('stops cleanly when soft time budget is exhausted, leaving remaining recipients pending', async () => {
    const spy = vi
      .spyOn(metaApi, 'sendTemplateMessage')
      .mockResolvedValue({ messageId: 'wamid-1' });
    const updatedIds: string[] = [];
    const recipientDb = {
      from(table: string) {
        let eqStatus: string | null = null;
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (col: string, val: unknown) => {
            if (col === 'status') eqStatus = val as string;
            if (table === 'broadcast_recipients' && col === 'id') {
              updatedIds.push(String(val));
            }
            return b;
          },
          update: () => b,
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: eqStatus === 'pending' ? 2 : 1, error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;

    const ticks = [1000, 1200, 1600];
    let tickIdx = 0;
    const result = await deliverBroadcast(
      recipientDb,
      {
        broadcastId: 'b-budget',
        templateName: 'promo',
        templateLanguage: 'en_US',
        phoneNumberId: 'pn-1',
        accessToken: 'tok',
        templateRow: null,
        rejected: 0,
        planned: [
          { recipientRowId: 'r1', phone: '919999999901', params: ['A'] },
          { recipientRowId: 'r2', phone: '919999999902', params: ['B'] },
          { recipientRowId: 'r3', phone: '919999999903', params: ['C'] },
        ],
      },
      {
        concurrency: 1,
        batchDelayMs: 0,
        checkWebhookRateLimitEvery: 0,
        maxDurationMs: 500,
        now: () => ticks[Math.min(tickIdx++, ticks.length - 1)],
      },
    );

    expect(result.stoppedReason).toBe('time_budget');
    expect(result.attempted).toBe(1);
    expect(updatedIds).toEqual(['r1']);
    spy.mockRestore();
  });

  it('circuit-breaks cleanly on consecutive 130429 rate-limit failures', async () => {
    const spy = vi
      .spyOn(metaApi, 'sendTemplateMessage')
      .mockRejectedValue(
        new Error('[130429] Rate limit hit: too many messages sent'),
      );
    const updatedIds: string[] = [];
    const recipientDb = {
      from(table: string) {
        let eqStatus: string | null = null;
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (col: string, val: unknown) => {
            if (col === 'status') eqStatus = val as string;
            if (table === 'broadcast_recipients' && col === 'id') {
              updatedIds.push(String(val));
            }
            return b;
          },
          update: () => b,
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: eqStatus === 'pending' ? 2 : 3, error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;

    const result = await deliverBroadcast(
      recipientDb,
      {
        broadcastId: 'b-rl',
        templateName: 'promo',
        templateLanguage: 'en_US',
        phoneNumberId: 'pn-1',
        accessToken: 'tok',
        templateRow: null,
        rejected: 0,
        planned: [
          { recipientRowId: 'r1', phone: '919999999901', params: [] },
          { recipientRowId: 'r2', phone: '919999999902', params: [] },
          { recipientRowId: 'r3', phone: '919999999903', params: [] },
          { recipientRowId: 'r4', phone: '919999999904', params: [] },
          { recipientRowId: 'r5', phone: '919999999905', params: [] },
        ],
      },
      {
        concurrency: 1,
        batchDelayMs: 0,
        checkWebhookRateLimitEvery: 0,
      },
    );

    expect(result.stoppedReason).toBe('rate_limit');
    expect(result.attempted).toBe(3);
    expect(result.failed).toBe(3);
    expect(updatedIds).toEqual(['r1', 'r2', 'r3']);
    spy.mockRestore();
  });

  it('circuit-breaks cleanly on consecutive 131042 Business eligibility payment errors', async () => {
    const spy = vi
      .spyOn(metaApi, 'sendTemplateMessage')
      .mockRejectedValue(
        new Error(
          '[131042] Business eligibility payment issue: Message failed to send because there were one or more errors related to your payment method.',
        ),
      );
    const updatedIds: string[] = [];
    const recipientDb = {
      from(table: string) {
        let eqStatus: string | null = null;
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (col: string, val: unknown) => {
            if (col === 'status') eqStatus = val as string;
            if (table === 'broadcast_recipients' && col === 'id') {
              updatedIds.push(String(val));
            }
            return b;
          },
          update: () => b,
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: eqStatus === 'pending' ? 1 : 3, error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;

    const result = await deliverBroadcast(
      recipientDb,
      {
        broadcastId: 'b-pay',
        templateName: 'promo',
        templateLanguage: 'en_US',
        phoneNumberId: 'pn-1',
        accessToken: 'tok',
        templateRow: null,
        rejected: 0,
        planned: [
          { recipientRowId: 'r1', phone: '919999999901', params: [] },
          { recipientRowId: 'r2', phone: '919999999902', params: [] },
          { recipientRowId: 'r3', phone: '919999999903', params: [] },
          { recipientRowId: 'r4', phone: '919999999904', params: [] },
        ],
      },
      {
        concurrency: 1,
        batchDelayMs: 0,
        checkWebhookRateLimitEvery: 0,
      },
    );

    expect(result.stoppedReason).toBe('payment_issue');
    expect(result.attempted).toBe(3);
    expect(updatedIds).toEqual(['r1', 'r2', 'r3']);
    spy.mockRestore();
  });
});
