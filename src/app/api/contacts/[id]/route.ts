import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ContactDeleteError,
  deleteContactsForAccount,
} from '@/lib/contacts/delete-contact';
import { isUuid } from '@/lib/api/v1/pagination';

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRole('agent');
    const { id } = await params;

    if (!isUuid(id)) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }

    const { deletedIds } = await deleteContactsForAccount(
      ctx.supabase,
      ctx.accountId,
      [id],
    );

    if (deletedIds.length === 0) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }

    return NextResponse.json({ ok: true, id });
  } catch (error) {
    if (error instanceof ContactDeleteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
