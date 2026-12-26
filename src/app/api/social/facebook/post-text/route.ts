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
    if (
      body.scheduled_at !== undefined &&
      body.scheduled_at !== null &&
      typeof body.scheduled_at !== 'string'
    ) {
      throw new FacebookPostError("'scheduled_at' must be an ISO timestamp string.", 400);
    }
    const link = typeof body.link === 'string' ? body.link : undefined;
    const scheduledAt =
      typeof body.scheduled_at === 'string' ? body.scheduled_at : undefined;
    return publishFacebookTextPost({ message, link, scheduledAt });
  });
}
