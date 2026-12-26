import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import {
  FacebookPostError,
  deleteFacebookPagePost,
  publishFacebookScheduledPostNow,
} from '@/lib/social/facebook';

function mapRouteError(error: unknown) {
  if (
    error instanceof UnauthorizedError ||
    error instanceof ForbiddenError
  ) {
    return toErrorResponse(error);
  }
  if (error instanceof FacebookPostError) {
    return NextResponse.json(
      {
        error: error.message,
        ...(error.code !== undefined ? { code: error.code } : {}),
        ...(error.subcode !== undefined ? { subcode: error.subcode } : {}),
      },
      { status: error.status },
    );
  }
  console.error('[social/facebook/posts/[id]] Unexpected error:', error);
  return NextResponse.json(
    { error: 'Facebook request failed.' },
    { status: 500 },
  );
}

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    await requireRole('agent');
    const { id } = await context.params;
    await publishFacebookScheduledPostNow(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    return mapRouteError(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    await requireRole('agent');
    const { id } = await context.params;
    await deleteFacebookPagePost(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    return mapRouteError(error);
  }
}
