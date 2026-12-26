import { handleFacebookPostRequest } from '@/lib/social/facebook-route';
import { FacebookPostError } from '@/lib/social/facebook';
import {
  publishInstagramMultiPhotoPost,
  publishInstagramPhotoPost,
} from '@/lib/social/instagram';
import { parseRequestImageUrls } from '@/lib/social/photo-helpers';

export async function POST(request: Request) {
  return handleFacebookPostRequest(request, async (body) => {
    const imageUrls = parseRequestImageUrls(body.image_urls, body.image_url);
    if (body.caption !== undefined && typeof body.caption !== 'string') {
      throw new FacebookPostError("'caption' must be a string.", 400);
    }
    const caption =
      typeof body.caption === 'string' ? body.caption : undefined;
    const res =
      imageUrls.length > 1
        ? await publishInstagramMultiPhotoPost({ imageUrls, caption })
        : await publishInstagramPhotoPost({
            imageUrl: imageUrls[0] ?? '',
            caption,
          });
    return {
      id: res.id,
      ...(res.permalink ? { post_id: res.permalink } : {}),
    };
  });
}
