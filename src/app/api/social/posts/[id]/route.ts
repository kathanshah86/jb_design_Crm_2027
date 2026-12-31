import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { FacebookPostError } from '@/lib/social/facebook';
import { dispatchQueuedSocialRow } from '@/lib/social/dispatch-queued';

/** Publish a CRM-queued `social_posts` row immediately. */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await context.params;

    const { data: post, error: loadErr } = await supabase
      .from('social_posts')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (loadErr) {
      return NextResponse.json({ error: loadErr.message }, { status: 500 });
    }
    if (!post) {
      return NextResponse.json({ error: 'Scheduled post not found.' }, { status: 404 });
    }
    if (post.status !== 'scheduled') {
      return NextResponse.json(
        { error: `Cannot publish a post with status '${post.status}'.` },
        { status: 400 },
      );
    }

    try {
      const { metaPostId, permalinkUrl } = await dispatchQueuedSocialRow(post);

      await supabase
        .from('social_posts')
        .update({
          status: 'published',
          published_at: new Date().toISOString(),
          meta_post_id: metaPostId,
          permalink_url: permalinkUrl,
          error_message: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .eq('account_id', accountId);

      return NextResponse.json({
        success: true,
        id: metaPostId,
        permalink: permalinkUrl,
      });
    } catch (err) {
      const msg =
        err instanceof FacebookPostError ? err.message : 'Publish failed.';
      await supabase
        .from('social_posts')
        .update({
          status: 'failed',
          error_message: msg,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .eq('account_id', accountId);
      return NextResponse.json(
        { error: msg },
        { status: err instanceof FacebookPostError ? err.status : 502 },
      );
    }
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error);
    }
    console.error('[social/posts/[id]] POST unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to publish post.' },
      { status: 500 },
    );
  }
}

/** Delete/cancel a CRM-queued `social_posts` row. */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await context.params;

    const { error } = await supabase
      .from('social_posts')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error);
    }
    console.error('[social/posts/[id]] DELETE unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to delete post.' },
      { status: 500 },
    );
  }
}
