import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findOrCreateContact: vi.fn(),
  setContactTags: vi.fn(),
  addContactTags: vi.fn(),
  getContactById: vi.fn(),
  runAutomationsForTrigger: vi.fn(),
  afterCallbacks: [] as Array<() => unknown>,
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (callback: () => unknown) => {
    mocks.afterCallbacks.push(callback);
  },
}));

vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: mocks.runAutomationsForTrigger,
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: {},
    accountId: 'account-1',
  })),
}));

vi.mock('@/lib/api/v1/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: vi.fn(async () => 'owner-1'),
  findOrCreateContact: mocks.findOrCreateContact,
  setContactTags: mocks.setContactTags,
  addContactTags: mocks.addContactTags,
  getContactById: mocks.getContactById,
}));

import { POST } from './route';

function createRequest(body: unknown) {
  return new Request('https://x.test/api/v1/contacts', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const mock of [
    mocks.findOrCreateContact,
    mocks.setContactTags,
    mocks.addContactTags,
    mocks.getContactById,
    mocks.runAutomationsForTrigger,
  ]) {
    mock.mockReset();
  }
  mocks.afterCallbacks = [];
  mocks.getContactById.mockResolvedValue({ id: 'c1', tags: [] });
});

describe('POST /api/v1/contacts tags & automations', () => {
  it('adds the requested tags to an existing contact without removing others or firing new_contact_created', async () => {
    mocks.findOrCreateContact.mockResolvedValue({ id: 'c1', created: false });

    const res = await POST(createRequest({ phone: '+14155550123', tags: ['vip'] }));

    expect(res.status).toBe(200);
    expect(mocks.addContactTags).toHaveBeenCalledWith(
      {},
      'account-1',
      'owner-1',
      'c1',
      ['vip']
    );
    expect(mocks.setContactTags).not.toHaveBeenCalled();
    expect(mocks.afterCallbacks).toHaveLength(0);
  });

  it('sets the tags of a newly created contact and dispatches new_contact_created', async () => {
    mocks.findOrCreateContact.mockResolvedValue({ id: 'c2', created: true });

    const res = await POST(createRequest({ phone: '+14155550123', tags: ['vip', 1] }));

    expect(res.status).toBe(201);
    expect(mocks.setContactTags).toHaveBeenCalledWith(
      {},
      'account-1',
      'owner-1',
      'c2',
      ['vip']
    );
    expect(mocks.addContactTags).not.toHaveBeenCalled();
    expect(mocks.afterCallbacks).toHaveLength(1);
    await mocks.afterCallbacks[0]();
    expect(mocks.runAutomationsForTrigger).toHaveBeenCalledWith({
      accountId: 'account-1',
      triggerType: 'new_contact_created',
      contactId: 'c2',
    });
  });

  it('leaves tags alone when none are passed', async () => {
    mocks.findOrCreateContact.mockResolvedValue({ id: 'c1', created: false });

    await POST(createRequest({ phone: '+14155550123' }));

    expect(mocks.addContactTags).not.toHaveBeenCalled();
    expect(mocks.setContactTags).not.toHaveBeenCalled();
  });
});
