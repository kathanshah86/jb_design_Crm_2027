import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ContactDeleteError,
  deleteContactsForAccount,
} from '@/lib/contacts/delete-contact';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      ids?: unknown;
    } | null;

    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((v): v is string => typeof v === 'string')
      : [];

    if (ids.length === 0) {
      return NextResponse.json(
        { error: 'At least one contact id is required' },
        { status: 400 },
      );
    }

    const { deletedIds } = await deleteContactsForAccount(
      ctx.supabase,
      ctx.accountId,
      ids,
    );

    return NextResponse.json({ ok: true, deletedIds });
  } catch (error) {
    if (error instanceof ContactDeleteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
