import type { SupabaseClient } from '@supabase/supabase-js';

import { isUuid } from '@/lib/api/v1/pagination';

export class ContactDeleteError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ContactDeleteError';
    this.status = status;
  }
}

export interface DeleteContactsResult {
  deletedIds: string[];
}

/**
 * Delete one or more contacts scoped to `accountId`.
 *
 * Before deleting `contacts` (which cascades to `conversations`), clears any
 * `deals.conversation_id` links pointing to those conversations so deletion
 * succeeds even if `deals_conversation_id_fkey` lacks `ON DELETE SET NULL`.
 */
export async function deleteContactsForAccount(
  db: SupabaseClient,
  accountId: string,
  rawIds: readonly string[],
): Promise<DeleteContactsResult> {
  const uniqueIds = Array.from(
    new Set(rawIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    throw new ContactDeleteError('At least one contact id is required', 400);
  }
  if (uniqueIds.some((id) => !isUuid(id))) {
    throw new ContactDeleteError('Invalid contact id', 400);
  }

  const { data: conversations, error: convErr } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .in('contact_id', uniqueIds);

  if (convErr) {
    throw new ContactDeleteError(convErr.message, 500);
  }

  const conversationIds = (conversations ?? [])
    .map((c) => (c as { id?: string }).id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  if (conversationIds.length > 0) {
    const { error: dealsErr } = await db
      .from('deals')
      .update({ conversation_id: null })
      .eq('account_id', accountId)
      .in('conversation_id', conversationIds);

    if (dealsErr) {
      throw new ContactDeleteError(dealsErr.message, 500);
    }
  }

  const { data: deleted, error: deleteErr } = await db
    .from('contacts')
    .delete()
    .eq('account_id', accountId)
    .in('id', uniqueIds)
    .select('id');

  if (deleteErr) {
    throw new ContactDeleteError(deleteErr.message, 500);
  }

  const deletedIds = (deleted ?? [])
    .map((row) => (row as { id?: string }).id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  return { deletedIds };
}
