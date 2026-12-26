import { handleFacebookPostRequest } from '@/lib/social/facebook-route';
import {
  FacebookPostError,
  publishFacebookMultiPhotoPost,
  publishFacebookPhotoPost,
} from '@/lib/social/facebook';
import { parseRequestImageUrls } from '@/lib/social/photo-helpers';

export async function POST(request: Request) {
  return handleFacebookPostRequest(request, async (body) => {
    const imageUrls = parseRequestImageUrls(body.image_urls, body.image_url);
    if (body.caption !== undefined && typeof body.caption !== 'string') {
      throw new FacebookPostError("'caption' must be a string.", 400);
    }
    if (
      body.scheduled_at !== undefined &&
      body.scheduled_at !== null &&
      typeof body.scheduled_at !== 'string'
    ) {
      throw new FacebookPostError("'scheduled_at' must be an ISO timestamp string.", 400);
    }
    const caption =
      typeof body.caption === 'string' ? body.caption : undefined;
    const scheduledAt =
      typeof body.scheduled_at === 'string' ? body.scheduled_at : undefined;

    if (imageUrls.length > 1) {
      return publishFacebookMultiPhotoPost({ imageUrls, caption, scheduledAt });
    }
    return publishFacebookPhotoPost({
      imageUrl: imageUrls[0] ?? '',
      caption,
      scheduledAt,
    });
  });
}
