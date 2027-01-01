import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError } from './broadcast-core';
import {
  claimBroadcastDelivery,
  planBroadcastResume,
  releaseBroadcastDelivery,
  summarizeBroadcastFailures,
  RESUME_MAX_PER_REQUEST,
  RESUME_MAX_SCAN_PAGES,
} from './broadcast-resume';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `decrypted:${v}`,
}));

// ============================================================
// Claim / release — the mutex that stops a double-send.
// ============================================================

interface ClaimCall {
  update: Record<string, unknown>;
  filters: Record<string, unknown>;
  or?: string;
}

function claimDb(returnedRows: unknown[], calls: ClaimCall[]): SupabaseClient {
  return {
    from() {
      const call: ClaimCall = { update: {}, filters: {} };
      const b: Record<string, unknown> = {
        update: (row: Record<string, unknown>) => {
          call.update = row;
          calls.push(call);
          return b;
        },
        eq: (col: string, val: unknown) => {
          call.filters[col] = val;
          return b;
        },
        or: (expr: string) => {
          call.or = expr;
          return b;
        },
        select: async () => ({ data: returnedRows, error: null }),
        then: (resolve: (r: { error: null }) => unknown) =>
          resolve({ error: null }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('claimBroadcastDelivery', () => {
  it('claims when the conditional UPDATE matched a row', async () => {
    const calls: ClaimCall[] = [];
    const ok = await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );

    expect(ok).toBe(true);
    expect(calls[0].filters).toEqual({ id: 'bc-1', account_id: 'acct-1' });
    expect(calls[0].update.delivery_locked_at).toBe(
      '2026-08-11T12:00:00.000Z',
    );
  });

  it('refuses when another pass already holds the lock', async () => {
    // The UPDATE's WHERE didn't match — someone else got there first.
    const ok = await claimBroadcastDelivery(
      claimDb([], []),
      'acct-1',
      'bc-1',
    );
    expect(ok).toBe(false);
  });

  it('treats a lock older than the staleness window as abandoned', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    // 30 minutes before "now" — a pass whose process died is recoverable
    // without touching the database by hand.
    expect(calls[0].or).toBe(
      'and(or(delivery_locked_at.is.null,delivery_locked_at.lt.2026-08-11T11:30:00.000Z),or(delivery_lease_until.is.null,delivery_lease_until.lt.2026-08-11T12:00:00.000Z))',
    );
  });

  it('waits out a live wizard send and revokes its lease when taking over', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    expect(calls[0].or).toContain('delivery_lease_until.lt.2026-08-11T12:00:00.000Z');
    expect(calls[0].update.delivery_lease_until).toBeNull();
  });

  it('is scoped to the account, so another tenant cannot claim it', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(claimDb([], calls), 'acct-9', 'bc-1');
    expect(calls[0].filters.account_id).toBe('acct-9');
  });

  it('uses the shorter 6-minute stale cutoff when force is true', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
      { force: true },
    );
    expect(calls[0].or).toContain('2026-08-11T11:54:00.000Z');
  });
});

describe('summarizeBroadcastFailures', () => {
  it('groups failed recipients by error message and flags Meta rate limits', () => {
    expect(
      summarizeBroadcastFailures([
        { status: 'delivered', error_message: null },
        { status: 'failed', error_message: '[130429] Rate limit hit' },
        { status: 'failed', error_message: '[131026] Message Undeliverable' },
        { status: 'failed', error_message: '[130429] Rate limit hit' },
      ]),
    ).toEqual([
      {
        error: '[130429] Rate limit hit',
        count: 2,
        category: 'rate_limit',
        retryable: true,
        isRateLimit: true,
        isPaymentIssue: false,
      },
      {
        error: '[131026] Message Undeliverable',
        count: 1,
        category: 'undeliverable',
        retryable: false,
        isRateLimit: false,
        isPaymentIssue: false,
      },
    ]);
  });
});

describe('releaseBroadcastDelivery', () => {
  it('clears the lock', async () => {
    const calls: ClaimCall[] = [];
    await releaseBroadcastDelivery(claimDb([], calls), 'bc-1');
    expect(calls[0].update).toEqual({ delivery_locked_at: null });
    expect(calls[0].filters).toEqual({ id: 'bc-1' });
  });
});

// ============================================================
// Planning — which recipients a pass picks up, and with what params.
// ============================================================

interface PlanFixture {
  broadcast?: Record<string, unknown> | null;
  recipients?: Record<string, unknown>[];
  recipientCount?: number;
  config?: Record<string, unknown> | null;
  templates?: Record<string, unknown>[];
}

interface PlanWrites {
  statusFilter?: unknown;
  failedIds?: unknown;
  failedIdBatches?: unknown[];
  failedUpdate?: Record<string, unknown>;
  ranges?: [number, number][];
}

function planDb(fx: PlanFixture, writes: PlanWrites = {}): SupabaseClient {
  return {
    from(table: string) {
      let range: [number, number] | null = null;
      let gtId: string | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        gt: (_col: string, val: string) => {
          gtId = val;
          return b;
        },
        order: () => b,
        range: (from: number, to: number) => {
          range = [from, to];
          writes.ranges = [...(writes.ranges ?? []), range];
          return b;
        },
        in: (col: string, vals: unknown) => {
          if (col === 'status') writes.statusFilter = vals;
          if (col === 'id') {
            writes.failedIds = vals;
            writes.failedIdBatches = [...(writes.failedIdBatches ?? []), vals];
          }
          return b;
        },
        update: (row: Record<string, unknown>) => {
          writes.failedUpdate = row;
          return b;
        },
        maybeSingle: async () => ({
          data: fx.broadcast === undefined ? null : fx.broadcast,
          error: null,
        }),
        single: async () => ({
          data: fx.config === undefined ? null : fx.config,
          error: null,
        }),
        then: (
          resolve: (r: { data: unknown[]; count?: number; error: null }) => unknown,
        ) => {
          if (table === 'broadcast_recipients') {
            const rawAll = fx.recipients ?? [];
            const all = gtId
              ? rawAll.filter((r) => String(r.id) > gtId!)
              : rawAll;
            return resolve({
              data: range ? all.slice(range[0], range[1] + 1) : all,
              count: fx.recipientCount ?? all.length,
              error: null,
            });
          }
          if (table === 'message_templates') {
            return resolve({ data: fx.templates ?? [], error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

const BROADCAST = {
  id: 'bc-1',
  template_name: 'order_update',
  template_language: 'en_US',
};

const CONFIG = { phone_number_id: 'pn-1', access_token: 'tok' };

function recipient(
  id: string,
  phone: string | null,
  params: unknown = ['A123'],
) {
  return {
    id,
    template_params: params,
    contact: phone ? { phone } : null,
  };
}

describe('planBroadcastResume', () => {
  it('plans the outstanding recipients with their frozen params', async () => {
    const writes: PlanWrites = {};
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567', ['A123', 'Friday']),
            recipient('r2', '+15559876543', ['B456', 'Monday']),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    expect(writes.statusFilter).toEqual(['pending']);
    // Phones are stored sanitized (no leading '+'), same as the shape
    // createBroadcast plans — deliverBroadcast feeds them to
    // phoneVariants from here.
    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r1',
        phone: '15551234567',
        params: ['A123', 'Friday'],
      },
      {
        recipientRowId: 'r2',
        phone: '15559876543',
        params: ['B456', 'Monday'],
      },
    ]);
    expect(plan.accessToken).toBe('decrypted:tok');
    expect(remaining).toBe(0);
    expect(unsendable).toBe(0);
  });

  it('scopes to failed rows when retrying, and to both for "all"', async () => {
    const failedWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        failedWrites,
      ),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(failedWrites.statusFilter).toEqual(['failed']);

    const allWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        allWrites,
      ),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(allWrites.statusFilter).toEqual(['pending', 'failed']);
  });

  it('treats a missing or malformed params column as no params', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: [
          // Rows created before migration 038 carry NULL.
          recipient('r1', '+15551234567', null),
          recipient('r2', '+15559876543', 'not-an-array'),
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned.map((p) => p.params)).toEqual([[], []]);
  });

  it('fails unsendable rows up front so they stop blocking the status', async () => {
    const writes: PlanWrites = {};
    const { plan, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567'),
            recipient('r2', null),
            recipient('r3', 'nonsense'),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    // Left 'pending', these would keep the broadcast in 'sending'
    // forever — the exact symptom being fixed.
    expect(unsendable).toBe(2);
    expect(writes.failedIds).toEqual(['r2', 'r3']);
    expect(writes.failedUpdate?.status).toBe('failed');
    expect(plan.planned).toHaveLength(1);
  });

  it('caps one pass and reports the leftover', async () => {
    const many = Array.from({ length: RESUME_MAX_PER_REQUEST + 25 }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: many }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    // Surfaced to the caller rather than silently dropped.
    expect(remaining).toBe(25);
  });

  it('counts the backlog the 1000-row page did not load', async () => {
    const firstPage = Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: firstPage,
        recipientCount: 2812,
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(remaining).toBe(2812 - RESUME_MAX_PER_REQUEST);
  });

  it('reads past a first page filled with unsendable rows', async () => {
    const writes: PlanWrites = {};
    const rows = [
      ...Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
        recipient(`bad${i}`, null),
      ),
      recipient('ok1', '+15551234567'),
      recipient('ok2', '+15559876543'),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(plan.planned.map((p) => p.recipientRowId)).toEqual(['ok1', 'ok2']);
    expect(remaining).toBe(0);
    expect(unsendable).toBe(RESUME_MAX_PER_REQUEST);
    expect(writes.ranges).toEqual([
      [0, RESUME_MAX_PER_REQUEST - 1],
      [RESUME_MAX_PER_REQUEST, 2 * RESUME_MAX_PER_REQUEST - 1],
    ]);
  });

  it('fills the cap from later pages and counts what it left unread', async () => {
    const rows = [
      ...Array.from({ length: 600 }, (_, i) => recipient(`bad${i}`, null)),
      ...Array.from({ length: RESUME_MAX_PER_REQUEST + 400 }, (_, i) =>
        recipient(`ok${i}`, '+1555000' + String(i).padStart(4, '0')),
      ),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(plan.planned[0].recipientRowId).toBe('ok0');
    expect(unsendable).toBe(600);
    expect(remaining).toBe(400);
  });

  it('returns an empty plan with the remainder when the scan budget runs out', async () => {
    const scanLimit = RESUME_MAX_SCAN_PAGES * RESUME_MAX_PER_REQUEST;
    const rows = [
      ...Array.from({ length: scanLimit }, (_, i) => recipient(`bad${i}`, null)),
      recipient('ok', '+15551234567'),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(plan.planned).toEqual([]);
    expect(unsendable).toBe(scanLimit);
    expect(remaining).toBe(1);
  });

  it('refuses when every outstanding row is unsendable', async () => {
    const writes: PlanWrites = {};
    await expect(
      planBroadcastResume(
        planDb(
          {
            broadcast: BROADCAST,
            config: CONFIG,
            recipients: [recipient('bad1', null), recipient('bad2', 'nonsense')],
          },
          writes,
        ),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toMatchObject({ code: 'nothing_to_resume' });
    expect(writes.failedIds).toEqual(['bad1', 'bad2']);
  });

  it('stamps many unsendable rows in URL-sized batches', async () => {
    const writes: PlanWrites = {};
    const rows = [
      recipient('ok', '+15551234567'),
      ...Array.from({ length: 250 }, (_, i) => recipient(`bad${i}`, null)),
    ];
    const { unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(unsendable).toBe(250);
    const batches = (writes.failedIdBatches ?? []) as string[][];
    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toHaveLength(250);
  });

  it('404s a broadcast that is not on this account', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: null }),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses when there is nothing outstanding', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: BROADCAST, config: CONFIG, recipients: [] }),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('only retries payment/CRM/rate-limit errors and excludes missing parameter and undeliverable errors', async () => {
    const rows = [
      {
        ...recipient('r1', '+15551234567'),
        status: 'failed',
        error_message:
          '[131042] Business eligibility payment issue: Message failed to send because there were one or more errors related to your payment method.',
      },
      {
        ...recipient('r2', '+15551234568'),
        status: 'failed',
        error_message: '[131026] Message undeliverable: Message Undeliverable.',
      },
      {
        ...recipient('r3', '+15551234569'),
        status: 'failed',
        error_message: '(#131008) Required parameter is missing',
      },
      {
        ...recipient('r4', '+15551234570'),
        status: 'failed',
        error_message: 'API request failed',
      },
    ];
    const { plan, skippedNonRetryable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(plan.planned.map((p) => p.recipientRowId)).toEqual(['r1', 'r4']);
    expect(skippedNonRetryable).toBe(2);

    // When only permanent failures exist, refuses with clear message.
    await expect(
      planBroadcastResume(
        planDb({
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [rows[1], rows[2]],
        }),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toMatchObject({ code: 'nothing_to_resume' });
  });

  it('uses keyset afterId cursoring cleanly across multi-chunk retries', async () => {
    const many = Array.from({ length: RESUME_MAX_PER_REQUEST + 3 }, (_, i) => ({
      ...recipient(`r${String(i).padStart(4, '0')}`, '+1555000' + String(i).padStart(4, '0')),
      status: 'failed',
      error_message: '[131042] Business eligibility payment issue',
    }));

    const first = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: many }),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(first.plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(first.remaining).toBe(3);
    expect(first.nextCursorId).toBe(
      `r${String(RESUME_MAX_PER_REQUEST - 1).padStart(4, '0')}`,
    );

    const second = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: many }),
      'acct-1',
      'bc-1',
      'failed',
      { afterId: first.nextCursorId },
    );
    expect(second.plan.planned).toHaveLength(3);
    expect(second.remaining).toBe(0);
    expect(second.nextCursorId).toBeNull();
  });

  it('resolves the template row for header + button components', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: { ...BROADCAST, template_language: 'en_US' },
        config: CONFIG,
        recipients: [recipient('r1', '+15551234567')],
        templates: [
          {
            id: 'tpl-1',
            user_id: 'u-1',
            name: 'order_update',
            // Synced from Meta as bare 'en' — the resolver bridges it.
            language: 'en',
            body_text: 'Your order {{1}} ships on {{2}}',
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.templateRow?.language).toBe('en');
  });
});
