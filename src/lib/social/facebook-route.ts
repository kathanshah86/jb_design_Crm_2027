import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import {
  RATE_LIMITS,
  checkRateLimit,
  rateLimitResponse,
} from '@/lib/rate-limit';
import {
  FacebookPostError,
  type FacebookPublishResult,
} from '@/lib/social/facebook';

/**
 * Shared adapter for `/api/social/facebook/*` routes: enforces authenticated
 * agent+ membership, applies per-user rate limiting, parses JSON bodies, and
 * converts domain/Meta errors into safe JSON responses without leaking tokens.
 */
export async function handleFacebookPostRequest(
  request: Request,
  handler: (body: Record<string, unknown>) => Promise<FacebookPublishResult>,
): Promise<NextResponse> {
  try {
    const { userId } = await requireRole('agent');

    const limit = checkRateLimit(`social-fb:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { error: 'Request body must be a JSON object.' },
        { status: 400 },
      );
    }

    const result = await handler(body);
    return NextResponse.json({
      success: true,
      ...result,
    });
  } catch (error) {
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
    console.error('[social/facebook] Unexpected route error:', error);
    return NextResponse.json(
      { error: 'Failed to publish Facebook post.' },
      { status: 500 },
    );
  }
}
