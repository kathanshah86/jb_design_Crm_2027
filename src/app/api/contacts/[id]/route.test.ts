import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  deleteContactsForAccount: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>(
    '@/lib/auth/account',
  );
  return {
    ...actual,
    requireRole: h.requireRole,
  };
});

vi.mock('@/lib/contacts/delete-contact', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/contacts/delete-contact')
  >('@/lib/contacts/delete-contact');
  return {
    ...actual,
    deleteContactsForAccount: h.deleteContactsForAccount,
  };
});

import { DELETE } from './route';
import { POST as BULK_DELETE } from '../bulk-delete/route';

const CONTACT_1 = '11111111-1111-4111-8111-111111111111';
const CONTACT_2 = '22222222-2222-4222-8222-222222222222';

describe('contact deletion routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.requireRole.mockResolvedValue({
      supabase: {},
      accountId: 'acc-1',
      userId: 'user-1',
      role: 'agent',
    });
  });

  it('DELETE /api/contacts/[id] returns 404 for a malformed UUID', async () => {
    const res = await DELETE(new Request('http://localhost/api/contacts/bad'), {
      params: Promise.resolve({ id: 'bad' }),
    });
    expect(res.status).toBe(404);
    expect(h.deleteContactsForAccount).not.toHaveBeenCalled();
  });

  it('DELETE /api/contacts/[id] returns 404 when no contact was deleted', async () => {
    h.deleteContactsForAccount.mockResolvedValue({ deletedIds: [] });

    const res = await DELETE(
      new Request(`http://localhost/api/contacts/${CONTACT_1}`),
      { params: Promise.resolve({ id: CONTACT_1 }) },
    );

    expect(res.status).toBe(404);
    expect(h.deleteContactsForAccount).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      [CONTACT_1],
    );
  });

  it('DELETE /api/contacts/[id] deletes the contact and returns ok', async () => {
    h.deleteContactsForAccount.mockResolvedValue({ deletedIds: [CONTACT_1] });

    const res = await DELETE(
      new Request(`http://localhost/api/contacts/${CONTACT_1}`),
      { params: Promise.resolve({ id: CONTACT_1 }) },
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, id: CONTACT_1 });
  });

  it('POST /api/contacts/bulk-delete returns 400 when ids is missing or empty', async () => {
    const res = await BULK_DELETE(
      new Request('http://localhost/api/contacts/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids: [] }),
      }),
    );
    expect(res.status).toBe(400);
    expect(h.deleteContactsForAccount).not.toHaveBeenCalled();
  });

  it('POST /api/contacts/bulk-delete deletes the provided ids', async () => {
    h.deleteContactsForAccount.mockResolvedValue({
      deletedIds: [CONTACT_1, CONTACT_2],
    });

    const res = await BULK_DELETE(
      new Request('http://localhost/api/contacts/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids: [CONTACT_1, CONTACT_2] }),
      }),
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      deletedIds: [CONTACT_1, CONTACT_2],
    });
  });
});
