import { handleFacebookPostRequest } from '@/lib/social/facebook-route';
import { FacebookPostError } from '@/lib/social/facebook';
import { publishInstagramVideoPost } from '@/lib/social/instagram';

export async function POST(request: Request) {
  return handleFacebookPostRequest(request, async (body) => {
    const videoUrl =
      typeof body.video_url === 'string' ? body.video_url : '';
    if (body.caption !== undefined && typeof body.caption !== 'string') {
      throw new FacebookPostError("'caption' must be a string.", 400);
    }
    const caption = typeof body.caption === 'string' ? body.caption : undefined;
    const res = await publishInstagramVideoPost({ videoUrl, caption });
    return {
      id: res.id,
      ...(res.permalink ? { post_id: res.permalink } : {}),
    };
  });
}
