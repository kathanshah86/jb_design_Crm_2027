import { handleFacebookPostRequest } from '@/lib/social/facebook-route';
import {
  FacebookPostError,
  publishFacebookTextPost,
} from '@/lib/social/facebook';

export async function POST(request: Request) {
  return handleFacebookPostRequest(request, async (body) => {
    const message = typeof body.message === 'string' ? body.message : '';
    if (body.link !== undefined && typeof body.link !== 'string') {
      throw new FacebookPostError("'link' must be a string.", 400);
    }
    const link = typeof body.link === 'string' ? body.link : undefined;
    return publishFacebookTextPost({ message, link });
  });
}
