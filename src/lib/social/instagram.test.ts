import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetFacebookTokenCacheForTests, FacebookPostError } from './facebook';
import {
  publishInstagramMultiPhotoPost,
  publishInstagramPhotoPost,
  publishInstagramVideoPost,
  resolveInstagramAccountId,
} from './instagram';

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async (url: string) =>
    url.startsWith('https://cdn.example.com/'),
  ),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Instagram posting service', () => {
  const originalEnv = { ...process.env };
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    __resetFacebookTokenCacheForTests();
    process.env.FB_PAGE_ID = '1582077818311960';
    process.env.FB_SYSTEM_USER_TOKEN = 'sys_secret_token';
    process.env.FB_GRAPH_API_VERSION = 'v21.0';
    delete process.env.IG_ACCOUNT_ID;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it('uses IG_ACCOUNT_ID env override when configured', async () => {
    process.env.IG_ACCOUNT_ID = '17841400000000001';
    const igId = await resolveInstagramAccountId();
    expect(igId).toBe('17841400000000001');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws clear setup error when no IG Business Account is linked to the Page', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: '1582077818311960', name: 'Jb Design' }),
    );

    await expect(resolveInstagramAccountId()).rejects.toMatchObject({
      name: 'FacebookPostError',
      status: 400,
    });
  });

  it('publishes photo container -> status poll -> media_publish -> permalink', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: '1582077818311960',
          name: 'Jb Design',
          instagram_business_account: { id: '17841411111111111', username: 'jbdesign' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: 'creation_123' }))
      .mockResolvedValueOnce(jsonResponse({ status_code: 'FINISHED' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'ig_media_456' }))
      .mockResolvedValueOnce(
        jsonResponse({ permalink: 'https://www.instagram.com/p/ABC123/' }),
      );

    const res = await publishInstagramPhotoPost({
      imageUrl: 'https://cdn.example.com/sofa.jpg',
      caption: 'New modular seating',
    });

    expect(res).toEqual({
      id: 'ig_media_456',
      permalink: 'https://www.instagram.com/p/ABC123/',
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      'https://graph.facebook.com/v21.0/17841411111111111/media',
    );
    expect(String(fetchMock.mock.calls[3][0])).toBe(
      'https://graph.facebook.com/v21.0/17841411111111111/media_publish',
    );
  });

  it('rejects empty imageUrl and non-deliverable URLs before calling Meta', async () => {
    await expect(
      publishInstagramPhotoPost({ imageUrl: '   ' }),
    ).rejects.toBeInstanceOf(FacebookPostError);

    await expect(
      publishInstagramPhotoPost({ imageUrl: 'https://127.0.0.1/internal.jpg' }),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws 502 if Instagram container fails processing', async () => {
    process.env.IG_ACCOUNT_ID = '17841411111111111';
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: 'creation_err' }))
      .mockResolvedValueOnce(jsonResponse({ status_code: 'ERROR' }));

    await expect(
      publishInstagramPhotoPost({ imageUrl: 'https://cdn.example.com/sofa.jpg' }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('publishes 2–10 photos as an Instagram CAROUSEL container', async () => {
    process.env.IG_ACCOUNT_ID = '17841411111111111';
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: 'child_1' }))
      .mockResolvedValueOnce(jsonResponse({ status_code: 'FINISHED' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'child_2' }))
      .mockResolvedValueOnce(jsonResponse({ status_code: 'FINISHED' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'carousel_99' }))
      .mockResolvedValueOnce(jsonResponse({ status_code: 'FINISHED' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'ig_carousel_pub' }))
      .mockResolvedValueOnce(
        jsonResponse({ permalink: 'https://www.instagram.com/p/CAROUSEL/' }),
      );

    const res = await publishInstagramMultiPhotoPost({
      imageUrls: [
        'https://cdn.example.com/slide1.jpg',
        'https://cdn.example.com/slide2.jpg',
      ],
      caption: 'Before & after gallery',
    });

    expect(res).toEqual({
      id: 'ig_carousel_pub',
      permalink: 'https://www.instagram.com/p/CAROUSEL/',
    });
    const carouselBody = JSON.parse(fetchMock.mock.calls[4][1]?.body as string);
    expect(carouselBody).toMatchObject({
      media_type: 'CAROUSEL',
      children: ['child_1', 'child_2'],
      caption: 'Before & after gallery',
    });
  });

  it('rejects more than 10 photos per Instagram carousel', async () => {
    const eleven = Array.from(
      { length: 11 },
      (_, i) => `https://cdn.example.com/${i}.jpg`,
    );
    await expect(
      publishInstagramMultiPhotoPost({ imageUrls: eleven }),
    ).rejects.toThrow(/at most 10 photos/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('publishes video as an Instagram REELS container', async () => {
    process.env.IG_ACCOUNT_ID = '17841411111111111';
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: 'reel_container_1' }))
      .mockResolvedValueOnce(jsonResponse({ status_code: 'FINISHED' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'ig_reel_pub_1' }))
      .mockResolvedValueOnce(
        jsonResponse({ permalink: 'https://www.instagram.com/reel/XYZ/' }),
      );

    const res = await publishInstagramVideoPost({
      videoUrl: 'https://cdn.example.com/reel.mp4',
      caption: 'New kitchen reveal',
    });

    expect(res).toEqual({
      id: 'ig_reel_pub_1',
      permalink: 'https://www.instagram.com/reel/XYZ/',
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body).toMatchObject({
      media_type: 'REELS',
      video_url: 'https://cdn.example.com/reel.mp4',
      share_to_feed: true,
      caption: 'New kitchen reveal',
    });
  });
});
