import {
  publishFacebookMultiPhotoPost,
  publishFacebookPhotoPost,
  publishFacebookTextPost,
  publishFacebookVideoPost,
} from '@/lib/social/facebook';
import {
  publishInstagramMultiPhotoPost,
  publishInstagramPhotoPost,
  publishInstagramVideoPost,
} from '@/lib/social/instagram';
import { extractStoredImageUrls } from '@/lib/social/photo-helpers';

export interface QueuedSocialRow {
  platform: unknown;
  post_type: unknown;
  message?: unknown;
  link_url?: unknown;
  image_url?: unknown;
  image_urls?: unknown;
}

/**
 * Publish a previously scheduled `social_posts` row (text, single/multi photo
 * or GIF, or video/Reel) to Facebook Page or Instagram.
 */
export async function dispatchQueuedSocialRow(
  row: QueuedSocialRow,
): Promise<{ metaPostId: string; permalinkUrl: string | null }> {
  const storedUrls = extractStoredImageUrls(row);
  const caption = (row.message as string | null) ?? undefined;

  if (row.platform === 'instagram') {
    if (row.post_type === 'video') {
      const res = await publishInstagramVideoPost({
        videoUrl: storedUrls[0] ?? '',
        caption,
      });
      return { metaPostId: res.id, permalinkUrl: res.permalink ?? null };
    }
    const res =
      storedUrls.length > 1
        ? await publishInstagramMultiPhotoPost({ imageUrls: storedUrls, caption })
        : await publishInstagramPhotoPost({
            imageUrl: storedUrls[0] ?? '',
            caption,
          });
    return { metaPostId: res.id, permalinkUrl: res.permalink ?? null };
  }

  if (row.post_type === 'video') {
    const res = await publishFacebookVideoPost({
      videoUrl: storedUrls[0] ?? '',
      caption,
    });
    return { metaPostId: res.post_id || res.id, permalinkUrl: null };
  }

  if (row.post_type === 'photo') {
    const res =
      storedUrls.length > 1
        ? await publishFacebookMultiPhotoPost({ imageUrls: storedUrls, caption })
        : await publishFacebookPhotoPost({
            imageUrl: storedUrls[0] ?? '',
            caption,
          });
    return { metaPostId: res.post_id || res.id, permalinkUrl: null };
  }

  const res = await publishFacebookTextPost({
    message: (row.message as string) ?? '',
    link: (row.link_url as string | null) ?? undefined,
  });
  return { metaPostId: res.id, permalinkUrl: null };
}
