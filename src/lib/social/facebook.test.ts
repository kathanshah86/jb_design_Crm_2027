import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
}));

import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import {
  FacebookPostError,
  __resetFacebookTokenCacheForTests,
  getFacebookPageAccessToken,
  listFacebookPagePosts,
  publishFacebookMultiPhotoPost,
  publishFacebookPhotoPost,
  publishFacebookTextPost,
  publishFacebookVideoPost,
  resolveFacebookScheduleTimestamp,
} from './facebook';

function jsonRes(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

describe('Facebook Page posting service', () => {
  beforeEach(() => {
    __resetFacebookTokenCacheForTests();
    vi.stubEnv('FB_PAGE_ID', '1582077818311960');
    vi.stubEnv('FB_SYSTEM_USER_TOKEN', 'SYS_TOKEN_SECRET');
    vi.stubEnv('FB_GRAPH_API_VERSION', 'v21.0');
    vi.mocked(isDeliverableUrl).mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('fetches and caches the Page Access Token from FB_SYSTEM_USER_TOKEN', async () => {
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(
        'https://graph.facebook.com/v21.0/1582077818311960?fields=access_token',
      );
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        'Bearer SYS_TOKEN_SECRET',
      );
      return jsonRes({ access_token: 'PAGE_TOKEN_1' });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const t1 = await getFacebookPageAccessToken();
    const t2 = await getFacebookPageAccessToken();

    expect(t1).toBe('PAGE_TOKEN_1');
    expect(t2).toBe('PAGE_TOKEN_1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('publishes text + optional link to /{pageId}/feed', async () => {
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('?fields=access_token')) {
        return jsonRes({ access_token: 'PAGE_TOKEN_1' });
      }
      expect(url).toBe('https://graph.facebook.com/v21.0/1582077818311960/feed');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(init?.body as string)).toEqual({
        message: 'New interior showcase!',
        link: 'https://jbdesign.example/portfolio',
        access_token: 'PAGE_TOKEN_1',
      });
      return jsonRes({ id: '1582077818311960_999' });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await publishFacebookTextPost({
      message: '  New interior showcase!  ',
      link: 'https://jbdesign.example/portfolio',
    });

    expect(result).toEqual({ id: '1582077818311960_999' });
  });

  it('publishes photo + caption to /{pageId}/photos after HTTPS and SSRF validation', async () => {
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('?fields=access_token')) {
        return jsonRes({ access_token: 'PAGE_TOKEN_1' });
      }
      expect(url).toBe(
        'https://graph.facebook.com/v21.0/1582077818311960/photos',
      );
      expect(JSON.parse(init?.body as string)).toEqual({
        url: 'https://cdn.example.com/room.jpg',
        caption: 'Living room makeover',
        access_token: 'PAGE_TOKEN_1',
      });
      return jsonRes({ id: 'photo_123', post_id: '1582077818311960_456' });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await publishFacebookPhotoPost({
      imageUrl: 'https://cdn.example.com/room.jpg',
      caption: 'Living room makeover',
    });

    expect(result).toEqual({
      id: 'photo_123',
      post_id: '1582077818311960_456',
    });
  });

  it('rejects non-HTTPS or private image URLs without calling Meta', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      publishFacebookPhotoPost({ imageUrl: 'http://cdn.example.com/room.jpg' }),
    ).rejects.toThrow(/HTTPS URL/);

    vi.mocked(isDeliverableUrl).mockResolvedValueOnce(false);
    await expect(
      publishFacebookPhotoPost({ imageUrl: 'https://127.0.0.1/secret.png' }),
    ).rejects.toThrow(/publicly reachable/);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refreshes the cached Page Access Token once on Meta OAuth error code 190', async () => {
    let tokenFetchCount = 0;
    let feedCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('?fields=access_token')) {
          tokenFetchCount += 1;
          return jsonRes({ access_token: `PAGE_TOKEN_${tokenFetchCount}` });
        }
        feedCalls += 1;
        const body = JSON.parse(init?.body as string) as { access_token: string };
        if (feedCalls === 1) {
          expect(body.access_token).toBe('PAGE_TOKEN_1');
          return jsonRes(
            { error: { message: 'Token expired', code: 190, error_subcode: 463 } },
            false,
            401,
          );
        }
        expect(body.access_token).toBe('PAGE_TOKEN_2');
        return jsonRes({ id: '1582077818311960_retry_ok' });
      }),
    );

    const res = await publishFacebookTextPost({ message: 'Hello JB Design' });
    expect(res).toEqual({ id: '1582077818311960_retry_ok' });
    expect(tokenFetchCount).toBe(2);
    expect(feedCalls).toBe(2);
  });

  it('surfaces Meta error details cleanly without leaking any tokens', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('?fields=access_token')) {
          return jsonRes({ access_token: 'SECRET_PAGE_TOKEN' });
        }
        return jsonRes(
          {
            error: {
              message: '(#200) Permissions error',
              type: 'OAuthException',
              code: 200,
              error_subcode: 123,
              fbtrace_id: 'trace-xyz',
            },
          },
          false,
          403,
        );
      }),
    );

    await expect(
      publishFacebookTextPost({ message: 'Test' }),
    ).rejects.toMatchObject({
      name: 'FacebookPostError',
      message: '(#200) Permissions error',
      status: 502,
      code: 200,
      subcode: 123,
    });

    const logged = JSON.stringify(errSpy.mock.calls);
    expect(logged).not.toContain('SYS_TOKEN_SECRET');
    expect(logged).not.toContain('SECRET_PAGE_TOKEN');
  });

  it('throws 500 when FB env vars are missing', async () => {
    vi.stubEnv('FB_PAGE_ID', '');
    await expect(getFacebookPageAccessToken()).rejects.toBeInstanceOf(
      FacebookPostError,
    );
  });

  it('validates Meta scheduling window (10 minutes to 30 days)', () => {
    const now = Date.now();
    const validTarget = new Date(now + 60 * 60 * 1000).toISOString();
    const valid = resolveFacebookScheduleTimestamp(validTarget);
    expect(valid.unixSeconds).toBe(Math.floor(new Date(validTarget).getTime() / 1000));

    expect(() =>
      resolveFacebookScheduleTimestamp(new Date(now + 2 * 60 * 1000).toISOString()),
    ).toThrow(/10 minutes/);

    expect(() =>
      resolveFacebookScheduleTimestamp(new Date(now + 35 * 24 * 60 * 60 * 1000).toISOString()),
    ).toThrow(/30 days/);
  });

  it('schedules text posts with published=false and scheduled_publish_time', async () => {
    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const expectedUnix = Math.floor(new Date(futureIso).getTime() / 1000);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('?fields=access_token')) {
          return jsonRes({ access_token: 'PAGE_TOKEN_1' });
        }
        expect(JSON.parse(init?.body as string)).toEqual({
          message: 'Scheduled design tip',
          published: false,
          scheduled_publish_time: expectedUnix,
          access_token: 'PAGE_TOKEN_1',
        });
        return jsonRes({ id: '1582077818311960_sched_1' });
      }),
    );

    const res = await publishFacebookTextPost({
      message: 'Scheduled design tip',
      scheduledAt: futureIso,
    });

    expect(res).toEqual({
      id: '1582077818311960_sched_1',
      scheduled: true,
      scheduled_for: new Date(expectedUnix * 1000).toISOString(),
    });
  });

  it('lists scheduled and published Facebook Page posts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('?fields=access_token')) {
          return jsonRes({ access_token: 'PAGE_TOKEN_1' });
        }
        if (url.includes('/scheduled_posts')) {
          return jsonRes({
            data: [
              {
                id: '1582_sched',
                message: 'Upcoming reveal',
                scheduled_publish_time: 1800000000,
              },
            ],
          });
        }
        return jsonRes({
          data: [
            {
              id: '1582_pub',
              message: 'Live update',
              created_time: '2026-12-20T10:00:00+0000',
              permalink_url: 'https://facebook.com/1582_pub',
            },
          ],
        });
      }),
    );

    const list = await listFacebookPagePosts();
    expect(list.scheduled).toHaveLength(1);
    expect(list.scheduled[0]).toMatchObject({
      id: '1582_sched',
      message: 'Upcoming reveal',
      status: 'scheduled',
    });
    expect(list.published).toHaveLength(1);
    expect(list.published[0]).toMatchObject({
      id: '1582_pub',
      message: 'Live update',
      status: 'published',
    });
  });

  it('publishes multi-photo posts (up to 10 photos) via unpublished photos + attached_media', async () => {
    const urls = [
      'https://cdn.example.com/1.jpg',
      'https://cdn.example.com/2.jpg',
      'https://cdn.example.com/3.jpg',
    ];
    let photoIdx = 0;
    let feedBody: Record<string, unknown> | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('?fields=access_token')) {
          return jsonRes({ access_token: 'PAGE_TOKEN_1' });
        }
        if (url.endsWith('/photos')) {
          photoIdx += 1;
          const body = JSON.parse(init?.body as string) as Record<string, unknown>;
          expect(body.published).toBe(false);
          expect(body.url).toBe(urls[photoIdx - 1]);
          return jsonRes({ id: `fb_photo_${photoIdx}` });
        }
        if (url.endsWith('/feed')) {
          feedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
          return jsonRes({ id: '1582077818311960_multi_1' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const res = await publishFacebookMultiPhotoPost({
      imageUrls: urls,
      caption: 'Full living room gallery',
    });

    expect(res).toEqual({ id: '1582077818311960_multi_1' });
    expect(photoIdx).toBe(3);
    expect(feedBody).toEqual({
      attached_media: [
        { media_fbid: 'fb_photo_1' },
        { media_fbid: 'fb_photo_2' },
        { media_fbid: 'fb_photo_3' },
      ],
      message: 'Full living room gallery',
      access_token: 'PAGE_TOKEN_1',
    });
  });

  it('rejects more than 10 photos per Facebook post without calling Meta', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const eleven = Array.from(
      { length: 11 },
      (_, i) => `https://cdn.example.com/${i}.jpg`,
    );
    await expect(
      publishFacebookMultiPhotoPost({ imageUrls: eleven }),
    ).rejects.toThrow(/at most 10 photos/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('publishes and schedules Facebook Page video posts via /{pageId}/videos', async () => {
    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const expectedUnix = Math.floor(new Date(futureIso).getTime() / 1000);
    let capturedBody: Record<string, unknown> | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('?fields=access_token')) {
          return jsonRes({ access_token: 'PAGE_TOKEN_1' });
        }
        expect(url).toBe('https://graph.facebook.com/v21.0/1582077818311960/videos');
        capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
        return jsonRes({ id: 'fb_video_99' });
      }),
    );

    const res = await publishFacebookVideoPost({
      videoUrl: 'https://cdn.example.com/walkthrough.mp4',
      title: 'Villa Tour',
      caption: 'Full interior walkthrough',
      scheduledAt: futureIso,
    });

    expect(res).toEqual({
      id: 'fb_video_99',
      scheduled: true,
      scheduled_for: new Date(expectedUnix * 1000).toISOString(),
    });
    expect(capturedBody).toEqual({
      file_url: 'https://cdn.example.com/walkthrough.mp4',
      title: 'Villa Tour',
      description: 'Full interior walkthrough',
      published: false,
      scheduled_publish_time: expectedUnix,
      access_token: 'PAGE_TOKEN_1',
    });
  });
});
