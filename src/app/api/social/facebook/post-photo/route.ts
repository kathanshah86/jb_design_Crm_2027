import { handleFacebookPostRequest } from '@/lib/social/facebook-route';
import {
  FacebookPostError,
  publishFacebookPhotoPost,
} from '@/lib/social/facebook';

export async function POST(request: Request) {
  return handleFacebookPostRequest(request, async (body) => {
    const imageUrl =
      typeof body.image_url === 'string' ? body.image_url : '';
    if (body.caption !== undefined && typeof body.caption !== 'string') {
      throw new FacebookPostError("'caption' must be a string.", 400);
    }
    const caption =
      typeof body.caption === 'string' ? body.caption : undefined;
    return publishFacebookPhotoPost({ imageUrl, caption });
  });
}
