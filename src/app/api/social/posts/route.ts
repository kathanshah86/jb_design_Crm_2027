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
  listFacebookPagePosts,
  publishFacebookPhotoPost,
  publishFacebookTextPost,
} from '@/lib/social/facebook';
import { publishInstagramPhotoPost } from '@/lib/social/instagram';

export type SocialPlatform = 'facebook' | 'instagram';

interface BatchPostItemInput {
  platforms?: unknown;
  mode?: unknown;
  message?: unknown;
  link?: unknown;
  image_url?: unknown;
  caption?: unknown;
  scheduled_at?: unknown;
}

export interface BatchItemResult {
  index: number;
  platform: SocialPlatform;
  ok: boolean;
  id?: string;
  post_id?: string;
  permalink?: string;
  scheduled?: boolean;
  scheduled_for?: string;
  error?: string;
}

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === 'PGRST205' ||
    error.code === '42P01' ||
    (error.message ?? '').includes('social_posts')
  );
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer');

    const [fbResult, crmResult] = await Promise.all([
      listFacebookPagePosts().catch((err) => ({
        scheduled: [],
        published: [],
        error: err instanceof Error ? err.message : 'Failed to load Facebook posts.',
      })),
      supabase
        .from('social_posts')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false })
        .limit(50),
    ]);

    const tableAvailable = !isMissingTableError(crmResult.error);
    const crmPosts = tableAvailable && Array.isArray(crmResult.data)
      ? crmResult.data
      : [];

    return NextResponse.json({
      facebook: fbResult,
      crmQueue: crmPosts,
      hasSocialPostsTable: tableAvailable,
    });
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error);
    }
    console.error('[social/posts] GET unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to load social posts.' },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`social-fb:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = (await request.json().catch(() => null)) as {
      items?: unknown;
    } | null;
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      return NextResponse.json(
        { error: 'Provide at least one post in items[].' },
        { status: 400 },
      );
    }
    if (body.items.length > 20) {
      return NextResponse.json(
        { error: 'You can submit at most 20 posts per batch.' },
        { status: 400 },
      );
    }

    const results: BatchItemResult[] = [];

    for (let i = 0; i < body.items.length; i += 1) {
      const raw = (body.items[i] ?? {}) as BatchPostItemInput;
      const platforms = Array.isArray(raw.platforms)
        ? Array.from(
            new Set(
              raw.platforms.filter(
                (p): p is SocialPlatform =>
                  p === 'facebook' || p === 'instagram',
              ),
            ),
          )
        : [];
      if (platforms.length === 0) {
        results.push({
          index: i,
          platform: 'facebook',
          ok: false,
          error: 'Select at least one platform (Facebook or Instagram).',
        });
        continue;
      }

      const mode = raw.mode === 'photo' ? 'photo' : 'text';
      const message = typeof raw.message === 'string' ? raw.message : '';
      const link = typeof raw.link === 'string' ? raw.link : undefined;
      const imageUrl = typeof raw.image_url === 'string' ? raw.image_url : '';
      const caption = typeof raw.caption === 'string' ? raw.caption : undefined;
      const scheduledAt =
        typeof raw.scheduled_at === 'string' && raw.scheduled_at.trim()
          ? raw.scheduled_at.trim()
          : undefined;

      for (const platform of platforms) {
        if (platform === 'facebook') {
          try {
            const pub =
              mode === 'photo'
                ? await publishFacebookPhotoPost({
                    imageUrl,
                    caption: caption ?? (message.trim() || undefined),
                    scheduledAt,
                  })
                : await publishFacebookTextPost({
                    message,
                    link,
                    scheduledAt,
                  });

            results.push({
              index: i,
              platform: 'facebook',
              ok: true,
              id: pub.id,
              post_id: pub.post_id,
              scheduled: pub.scheduled,
              scheduled_for: pub.scheduled_for,
            });

            // Best-effort audit record if migration 063 is applied.
            void supabase.from('social_posts').insert({
              account_id: accountId,
              created_by: userId,
              platform: 'facebook',
              post_type: mode,
              message: mode === 'photo' ? (caption ?? message) || null : message,
              link_url: link || null,
              image_url: imageUrl || null,
              status: pub.scheduled ? 'scheduled' : 'published',
              scheduled_for: pub.scheduled_for ?? null,
              published_at: pub.scheduled ? null : new Date().toISOString(),
              meta_post_id: pub.post_id || pub.id,
            });
          } catch (err) {
            results.push({
              index: i,
              platform: 'facebook',
              ok: false,
              error:
                err instanceof FacebookPostError
                  ? err.message
                  : 'Facebook publish failed.',
            });
          }
          continue;
        }

        // Instagram
        if (mode !== 'photo' || !imageUrl.trim()) {
          results.push({
            index: i,
            platform: 'instagram',
            ok: false,
            error: 'Instagram posts require Photo + Caption with a public HTTPS image.',
          });
          continue;
        }

        const igCaption = (caption ?? message).trim() || undefined;
        if (scheduledAt) {
          const schedDate = new Date(scheduledAt);
          if (Number.isNaN(schedDate.getTime()) || schedDate.getTime() <= Date.now()) {
            results.push({
              index: i,
              platform: 'instagram',
              ok: false,
              error: 'Scheduled Instagram date/time must be in the future.',
            });
            continue;
          }
          const { data: inserted, error: insErr } = await supabase
            .from('social_posts')
            .insert({
              account_id: accountId,
              created_by: userId,
              platform: 'instagram',
              post_type: 'photo',
              message: igCaption ?? null,
              image_url: imageUrl.trim(),
              status: 'scheduled',
              scheduled_for: schedDate.toISOString(),
            })
            .select('id, scheduled_for')
            .single();

          if (insErr) {
            results.push({
              index: i,
              platform: 'instagram',
              ok: false,
              error: isMissingTableError(insErr)
                ? 'To schedule Instagram posts for later, run migration 063_social_posts.sql in Supabase first (or post to Instagram immediately).'
                : insErr.message,
            });
          } else {
            results.push({
              index: i,
              platform: 'instagram',
              ok: true,
              id: inserted.id as string,
              scheduled: true,
              scheduled_for: inserted.scheduled_for as string,
            });
          }
          continue;
        }

        try {
          const igRes = await publishInstagramPhotoPost({
            imageUrl,
            caption: igCaption,
          });
          results.push({
            index: i,
            platform: 'instagram',
            ok: true,
            id: igRes.id,
            permalink: igRes.permalink,
          });
          void supabase.from('social_posts').insert({
            account_id: accountId,
            created_by: userId,
            platform: 'instagram',
            post_type: 'photo',
            message: igCaption ?? null,
            image_url: imageUrl.trim(),
            status: 'published',
            published_at: new Date().toISOString(),
            meta_post_id: igRes.id,
            permalink_url: igRes.permalink ?? null,
          });
        } catch (err) {
          results.push({
            index: i,
            platform: 'instagram',
            ok: false,
            error:
              err instanceof FacebookPostError
                ? err.message
                : 'Instagram publish failed.',
          });
        }
      }
    }

    const succeeded = results.filter((r) => r.ok).length;
    const failed = results.length - succeeded;

    return NextResponse.json(
      {
        success: failed === 0,
        succeeded,
        failed,
        results,
      },
      { status: succeeded > 0 ? 200 : 400 },
    );
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error);
    }
    console.error('[social/posts] POST unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to process social posts.' },
      { status: 500 },
    );
  }
}
