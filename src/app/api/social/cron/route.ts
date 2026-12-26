import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  publishInstagramMultiPhotoPost,
  publishInstagramPhotoPost,
} from '@/lib/social/instagram';
import {
  FacebookPostError,
  publishFacebookMultiPhotoPost,
  publishFacebookPhotoPost,
  publishFacebookTextPost,
} from '@/lib/social/facebook';
import { extractStoredImageUrls } from '@/lib/social/photo-helpers';

function isAuthorizedCron(request: Request): { ok: boolean; configured: boolean } {
  const automationSecret = process.env.AUTOMATION_CRON_SECRET?.trim();
  const vercelCronSecret = process.env.CRON_SECRET?.trim();
  if (!automationSecret && !vercelCronSecret) {
    return { ok: false, configured: false };
  }

  const checkSecret = (supplied: string, expected: string | undefined) => {
    if (!expected) return false;
    const a = Buffer.from(supplied);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const headerSecret = request.headers.get('x-cron-secret') ?? '';
  const authHeader = (request.headers.get('authorization') ?? '')
    .replace(/^\s*bearer\s+/i, '')
    .trim();

  const ok =
    checkSecret(headerSecret, automationSecret) ||
    checkSecret(authHeader, vercelCronSecret);
  return { ok, configured: true };
}

/**
 * Drain due CRM-queued `social_posts` rows (Instagram scheduled posts and
 * any CRM-queued Facebook posts). Facebook native scheduled posts are
 * published automatically on Meta's own servers.
 */
export async function GET(request: Request) {
  const auth = isAuthorizedCron(request);
  if (!auth.configured) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  if (!auth.ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const admin = supabaseAdmin();
  const { data: due, error } = await admin
    .from('social_posts')
    .select('*')
    .eq('status', 'scheduled')
    .lte('scheduled_for', new Date().toISOString())
    .order('scheduled_for', { ascending: true })
    .limit(20);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (!due || due.length === 0) {
    return NextResponse.json({ processed: 0, published: 0, failed: 0 });
  }

  let published = 0;
  let failed = 0;

  for (const row of due) {
    const id = row.id as string;
    const { data: claimed } = await admin
      .from('social_posts')
      .update({ status: 'publishing', updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('status', 'scheduled')
      .select('id')
      .maybeSingle();

    if (!claimed) continue;

    try {
      let metaPostId = '';
      let permalinkUrl: string | null = null;

      const storedUrls = extractStoredImageUrls(row);
      if (row.platform === 'instagram') {
        const res =
          storedUrls.length > 1
            ? await publishInstagramMultiPhotoPost({
                imageUrls: storedUrls,
                caption: (row.message as string | null) ?? undefined,
              })
            : await publishInstagramPhotoPost({
                imageUrl: storedUrls[0] ?? '',
                caption: (row.message as string | null) ?? undefined,
              });
        metaPostId = res.id;
        permalinkUrl = res.permalink ?? null;
      } else if (row.post_type === 'photo') {
        const res =
          storedUrls.length > 1
            ? await publishFacebookMultiPhotoPost({
                imageUrls: storedUrls,
                caption: (row.message as string | null) ?? undefined,
              })
            : await publishFacebookPhotoPost({
                imageUrl: storedUrls[0] ?? '',
                caption: (row.message as string | null) ?? undefined,
              });
        metaPostId = res.post_id || res.id;
      } else {
        const res = await publishFacebookTextPost({
          message: (row.message as string) ?? '',
          link: (row.link_url as string | null) ?? undefined,
        });
        metaPostId = res.id;
      }

      await admin
        .from('social_posts')
        .update({
          status: 'published',
          published_at: new Date().toISOString(),
          meta_post_id: metaPostId,
          permalink_url: permalinkUrl,
          error_message: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);
      published += 1;
    } catch (err) {
      const msg =
        err instanceof FacebookPostError ? err.message : 'Scheduled publish failed.';
      await admin
        .from('social_posts')
        .update({
          status: 'failed',
          error_message: msg,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);
      failed += 1;
    }
  }

  return NextResponse.json({
    processed: published + failed,
    published,
    failed,
  });
}
