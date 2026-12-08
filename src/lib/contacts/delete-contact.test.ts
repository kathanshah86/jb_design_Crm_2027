import { describe, expect, it } from 'vitest';

import {
  ContactDeleteError,
  deleteContactsForAccount,
} from './delete-contact';

const CONTACT_1 = '11111111-1111-4111-8111-111111111111';
const CONTACT_2 = '22222222-2222-4222-8222-222222222222';
const CONV_1 = '33333333-3333-4333-8333-333333333333';

interface FakeDbOptions {
  conversations?: { id: string }[];
  deletedContacts?: { id: string }[];
  dealsError?: { message: string } | null;
  deleteError?: { message: string } | null;
}

function makeFakeDb(opts: FakeDbOptions = {}) {
  const calls: {
    table: string;
    op: string;
    filters: Record<string, unknown>;
    payload?: unknown;
  }[] = [];

  const db = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let op = 'select';
      let payload: unknown;

      const chain = {
        select() {
          if (op === 'select') op = 'select';
          return chain;
        },
        update(patch: unknown) {
          op = 'update';
          payload = patch;
          return chain;
        },
        delete() {
          op = 'delete';
          return chain;
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return chain;
        },
        in(col: string, vals: unknown) {
          filters[col] = vals;
          return chain;
        },
        then(resolve: (res: { data: unknown; error: unknown }) => void) {
          calls.push({ table, op, filters: { ...filters }, payload });
          if (table === 'conversations') {
            return resolve({ data: opts.conversations ?? [], error: null });
          }
          if (table === 'deals') {
            return resolve({ data: null, error: opts.dealsError ?? null });
          }
          if (table === 'contacts' && op === 'delete') {
            return resolve({
              data: opts.deletedContacts ?? [],
              error: opts.deleteError ?? null,
            });
          }
          return resolve({ data: [], error: null });
        },
      };
      return chain;
    },
  };

  return {
    db: db as unknown as Parameters<typeof deleteContactsForAccount>[0],
    calls,
  };
}

describe('deleteContactsForAccount', () => {
  it('rejects empty contact lists and malformed UUIDs before querying', async () => {
    const { db, calls } = makeFakeDb();
    await expect(deleteContactsForAccount(db, 'acc-1', [])).rejects.toThrow(
      ContactDeleteError,
    );
    await expect(
      deleteContactsForAccount(db, 'acc-1', ['not-a-uuid']),
    ).rejects.toThrow(ContactDeleteError);
    expect(calls).toHaveLength(0);
  });

  it('clears deal conversation links before deleting contacts', async () => {
    const { db, calls } = makeFakeDb({
      conversations: [{ id: CONV_1 }],
      deletedContacts: [{ id: CONTACT_1 }, { id: CONTACT_2 }],
    });

    const result = await deleteContactsForAccount(db, 'acc-1', [
      CONTACT_1,
      CONTACT_2,
      CONTACT_1,
    ]);

    expect(result.deletedIds).toEqual([CONTACT_1, CONTACT_2]);
    expect(calls).toEqual([
      {
        table: 'conversations',
        op: 'select',
        filters: { account_id: 'acc-1', contact_id: [CONTACT_1, CONTACT_2] },
        payload: undefined,
      },
      {
        table: 'deals',
        op: 'update',
        filters: { account_id: 'acc-1', conversation_id: [CONV_1] },
        payload: { conversation_id: null },
      },
      {
        table: 'contacts',
        op: 'delete',
        filters: { account_id: 'acc-1', id: [CONTACT_1, CONTACT_2] },
        payload: undefined,
      },
    ]);
  });

  it('skips updating deals when the contacts have no conversations', async () => {
    const { db, calls } = makeFakeDb({
      conversations: [],
      deletedContacts: [{ id: CONTACT_1 }],
    });

    const result = await deleteContactsForAccount(db, 'acc-1', [CONTACT_1]);

    expect(result.deletedIds).toEqual([CONTACT_1]);
    expect(calls.map((c) => c.table)).toEqual(['conversations', 'contacts']);
  });

  it('throws ContactDeleteError(500) if Supabase delete fails', async () => {
    const { db } = makeFakeDb({
      deleteError: { message: 'boom' },
    });

    await expect(
      deleteContactsForAccount(db, 'acc-1', [CONTACT_1]),
    ).rejects.toMatchObject({
      status: 500,
      message: 'boom',
    });
  });
});
