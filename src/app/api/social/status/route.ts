import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { getSocialConnectionsStatus } from '@/lib/social/facebook';

export async function GET() {
  try {
    await requireRole('viewer');
    const status = await getSocialConnectionsStatus();
    return NextResponse.json(status);
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error);
    }
    console.error('[social/status] Unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to load social connections.' },
      { status: 500 },
    );
  }
}
