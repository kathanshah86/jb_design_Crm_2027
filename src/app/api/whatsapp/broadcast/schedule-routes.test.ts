import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/account';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  supabaseAdmin: vi.fn(() => ({ admin: true })),
  dispatchDueBroadcasts: vi.fn(),
  afterTasks: [] as Array<() => Promise<void>>,
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<void>) => {
    mocks.afterTasks.push(fn);
  },
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: mocks.requireRole,
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: mocks.supabaseAdmin,
}));

vi.mock('@/lib/whatsapp/broadcast-schedule', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-schedule')>()),
  dispatchDueBroadcasts: mocks.dispatchDueBroadcasts,
}));

import { GET as getBroadcastCron } from './cron/route';
import { POST as postProcessDue } from './process-due/route';

describe('Scheduled broadcast cron and process-due routes', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.requireRole.mockReset();
    mocks.dispatchDueBroadcasts.mockReset();
    mocks.afterTasks.length = 0;
  });

  it('GET /api/whatsapp/broadcast/cron enforces secret and dispatches due broadcasts', async () => {
    const noConfig = await getBroadcastCron(
      new Request('https://app.test/api/whatsapp/broadcast/cron'),
    );
    expect(noConfig.status).toBe(503);

    vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron_secret_xyz');
    const bad = await getBroadcastCron(
      new Request('https://app.test/api/whatsapp/broadcast/cron', {
        headers: { 'x-cron-secret': 'nope' },
      }),
    );
    expect(bad.status).toBe(401);

    mocks.dispatchDueBroadcasts.mockResolvedValue({
      dueCount: 1,
      startedIds: ['bc-1'],
      skippedIds: [],
      failedIds: [],
    });

    const ok = await getBroadcastCron(
      new Request('https://app.test/api/whatsapp/broadcast/cron', {
        headers: { 'x-cron-secret': 'cron_secret_xyz' },
      }),
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({
      ok: true,
      dueCount: 1,
      startedIds: ['bc-1'],
      skippedIds: [],
      failedIds: [],
    });
    expect(mocks.dispatchDueBroadcasts).toHaveBeenCalledWith(
      { admin: true },
      expect.objectContaining({ limit: 10 }),
    );
  });

  it('POST /api/whatsapp/broadcast/process-due requires agent+ and scopes to accountId', async () => {
    mocks.requireRole.mockRejectedValueOnce(new UnauthorizedError());
    const unauth = await postProcessDue();
    expect(unauth.status).toBe(401);

    mocks.requireRole.mockRejectedValueOnce(new ForbiddenError());
    const forbidden = await postProcessDue();
    expect(forbidden.status).toBe(403);

    mocks.requireRole.mockResolvedValueOnce({ accountId: 'acct-99', userId: 'u-1' });
    mocks.dispatchDueBroadcasts.mockResolvedValueOnce({
      dueCount: 1,
      startedIds: ['bc-9'],
      skippedIds: [],
      failedIds: [],
    });

    const ok = await postProcessDue();
    expect(ok.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('agent');
    expect(mocks.dispatchDueBroadcasts).toHaveBeenCalledWith(
      { admin: true },
      expect.objectContaining({ accountId: 'acct-99', limit: 5 }),
    );
  });
});
