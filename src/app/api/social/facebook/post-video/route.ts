import { handleFacebookPostRequest } from '@/lib/social/facebook-route';
import {
  FacebookPostError,
  publishFacebookVideoPost,
} from '@/lib/social/facebook';

export async function POST(request: Request) {
  return handleFacebookPostRequest(request, async (body) => {
    const videoUrl =
      typeof body.video_url === 'string' ? body.video_url : '';
    if (body.title !== undefined && typeof body.title !== 'string') {
      throw new FacebookPostError("'title' must be a string.", 400);
    }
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
    const title = typeof body.title === 'string' ? body.title : undefined;
    const caption = typeof body.caption === 'string' ? body.caption : undefined;
    const scheduledAt =
      typeof body.scheduled_at === 'string' ? body.scheduled_at : undefined;
    return publishFacebookVideoPost({ videoUrl, title, caption, scheduledAt });
  });
}
