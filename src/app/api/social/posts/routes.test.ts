import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  publishFacebookTextPost: vi.fn(),
  publishFacebookPhotoPost: vi.fn(),
  publishFacebookMultiPhotoPost: vi.fn(),
  publishFacebookVideoPost: vi.fn(),
  listFacebookPagePosts: vi.fn(),
  getSocialConnectionsStatus: vi.fn(),
  publishInstagramPhotoPost: vi.fn(),
  publishInstagramMultiPhotoPost: vi.fn(),
  publishInstagramVideoPost: vi.fn(),
  supabaseFrom: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: mocks.requireRole,
}));

vi.mock('@/lib/social/facebook', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/social/facebook')>()),
  publishFacebookTextPost: mocks.publishFacebookTextPost,
  publishFacebookPhotoPost: mocks.publishFacebookPhotoPost,
  publishFacebookMultiPhotoPost: mocks.publishFacebookMultiPhotoPost,
  publishFacebookVideoPost: mocks.publishFacebookVideoPost,
  listFacebookPagePosts: mocks.listFacebookPagePosts,
  getSocialConnectionsStatus: mocks.getSocialConnectionsStatus,
}));

vi.mock('@/lib/social/instagram', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/social/instagram')>()),
  publishInstagramPhotoPost: mocks.publishInstagramPhotoPost,
  publishInstagramMultiPhotoPost: mocks.publishInstagramMultiPhotoPost,
  publishInstagramVideoPost: mocks.publishInstagramVideoPost,
}));

import { GET as getPosts, POST as postBatch } from './route';
import { GET as getStatus } from '../status/route';
import { POST as postInstagramPhoto } from '../instagram/post-photo/route';
import { GET as runSocialCron } from '../cron/route';

function makeSupabaseMock(opts?: { tableMissing?: boolean; insertedId?: string }) {
  const missingErr = { code: 'PGRST205', message: 'Could not find social_posts' };
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn(async () =>
      opts?.tableMissing ? { data: null, error: missingErr } : { data: [], error: null },
    ),
    insert: vi.fn(() => ({
      select: vi.fn(() => ({
        single: vi.fn(async () =>
          opts?.tableMissing
            ? { data: null, error: missingErr }
            : {
                data: {
                  id: opts?.insertedId ?? 'crm-row-1',
                  scheduled_for: '2026-12-30T10:00:00.000Z',
                },
                error: null,
              },
        ),
      })),
      then: undefined,
    })),
  };
  return { from: vi.fn(() => chain) };
}

describe('Social batch, Instagram, status & cron routes', () => {
  beforeEach(() => {
    __resetRateLimitForTests();
    mocks.requireRole.mockReset();
    mocks.publishFacebookTextPost.mockReset();
    mocks.publishFacebookPhotoPost.mockReset();
    mocks.publishFacebookMultiPhotoPost.mockReset();
    mocks.publishFacebookVideoPost.mockReset();
    mocks.listFacebookPagePosts.mockReset();
    mocks.getSocialConnectionsStatus.mockReset();
    mocks.publishInstagramPhotoPost.mockReset();
    mocks.publishInstagramMultiPhotoPost.mockReset();
    mocks.publishInstagramVideoPost.mockReset();
    vi.unstubAllEnvs();
  });

  it('GET /api/social/status requires viewer and returns connection status', async () => {
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1' });
    mocks.getSocialConnectionsStatus.mockResolvedValue({
      facebook: { connected: true, pageId: '1582', pageName: 'Jb Design' },
      instagram: { connected: false, missingReason: 'Link IG account' },
    });

    const res = await getStatus();
    expect(res.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    await expect(res.json()).resolves.toMatchObject({
      facebook: { connected: true, pageName: 'Jb Design' },
      instagram: { connected: false },
    });
  });

  it('GET /api/social/posts degrades gracefully if social_posts migration is missing', async () => {
    const supabase = makeSupabaseMock({ tableMissing: true });
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1', supabase });
    mocks.listFacebookPagePosts.mockResolvedValue({
      scheduled: [{ id: 'fb_s1', message: 'Soon', status: 'scheduled' }],
      published: [],
    });

    const res = await getPosts();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      facebook: {
        scheduled: [{ id: 'fb_s1', message: 'Soon', status: 'scheduled' }],
        published: [],
      },
      crmQueue: [],
      hasSocialPostsTable: false,
    });
  });

  it('POST /api/social/posts publishes multi-post batch to Facebook and Instagram', async () => {
    const supabase = makeSupabaseMock();
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1', supabase });
    mocks.publishFacebookTextPost.mockResolvedValue({
      id: 'fb_1',
      scheduled: true,
      scheduled_for: '2026-12-30T10:00:00.000Z',
    });
    mocks.publishFacebookPhotoPost.mockResolvedValue({ id: 'fb_p1', post_id: 'fb_p1' });
    mocks.publishInstagramPhotoPost.mockResolvedValue({
      id: 'ig_1',
      permalink: 'https://www.instagram.com/p/123/',
    });

    const req = new Request('https://app.test/api/social/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            platforms: ['facebook'],
            mode: 'text',
            message: 'Day 1 promo',
            scheduled_at: '2026-12-30T10:00:00.000Z',
          },
          {
            platforms: ['facebook', 'instagram'],
            mode: 'photo',
            image_url: 'https://cdn.example.com/look.jpg',
            caption: 'Kitchen showcase',
          },
        ],
      }),
    });

    const res = await postBatch(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.succeeded).toBe(3);
    expect(json.failed).toBe(0);
    expect(mocks.publishInstagramPhotoPost).toHaveBeenCalledWith({
      imageUrl: 'https://cdn.example.com/look.jpg',
      caption: 'Kitchen showcase',
    });
  });

  it('POST /api/social/instagram/post-photo rejects unauthenticated callers and publishes valid photos', async () => {
    mocks.requireRole.mockRejectedValueOnce(new UnauthorizedError());
    const unauth = await postInstagramPhoto(
      new Request('https://app.test/api/social/instagram/post-photo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_url: 'https://cdn.example.com/a.jpg' }),
      }),
    );
    expect(unauth.status).toBe(401);

    mocks.requireRole.mockResolvedValueOnce({ userId: 'u-1', accountId: 'a-1' });
    mocks.publishInstagramPhotoPost.mockResolvedValueOnce({
      id: 'ig_photo_99',
      permalink: 'https://www.instagram.com/p/XYZ/',
    });
    const ok = await postInstagramPhoto(
      new Request('https://app.test/api/social/instagram/post-photo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_url: 'https://cdn.example.com/a.jpg',
          caption: 'Custom wardrobe',
        }),
      }),
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({
      success: true,
      id: 'ig_photo_99',
      post_id: 'https://www.instagram.com/p/XYZ/',
    });
  });

  it('GET /api/social/cron requires valid cron secret', async () => {
    const noSecret = await runSocialCron(new Request('https://app.test/api/social/cron'));
    expect(noSecret.status).toBe(503);

    vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron_secret_123');
    const badAuth = await runSocialCron(
      new Request('https://app.test/api/social/cron', {
        headers: { 'x-cron-secret': 'wrong' },
      }),
    );
    expect(badAuth.status).toBe(401);
  });

  it('POST /api/social/posts dispatches multi-photo image_urls (up to 10) to Facebook and Instagram', async () => {
    const supabase = makeSupabaseMock();
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1', supabase });
    mocks.publishFacebookMultiPhotoPost.mockResolvedValue({ id: 'fb_multi_1' });
    mocks.publishInstagramMultiPhotoPost.mockResolvedValue({
      id: 'ig_multi_1',
      permalink: 'https://www.instagram.com/p/MULTI/',
    });

    const imageUrls = [
      'https://cdn.example.com/1.jpg',
      'https://cdn.example.com/2.jpg',
      'https://cdn.example.com/3.jpg',
    ];
    const req = new Request('https://app.test/api/social/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            platforms: ['facebook', 'instagram'],
            mode: 'photo',
            image_urls: imageUrls,
            caption: 'Three project angles',
          },
        ],
      }),
    });

    const res = await postBatch(req);
    expect(res.status).toBe(200);
    expect(mocks.publishFacebookMultiPhotoPost).toHaveBeenCalledWith({
      imageUrls,
      caption: 'Three project angles',
      scheduledAt: undefined,
    });
    expect(mocks.publishInstagramMultiPhotoPost).toHaveBeenCalledWith({
      imageUrls,
      caption: 'Three project angles',
    });
  });

  it('POST /api/social/posts rejects more than 10 photos in image_urls', async () => {
    const supabase = makeSupabaseMock();
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1', supabase });

    const req = new Request('https://app.test/api/social/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            platforms: ['facebook'],
            mode: 'photo',
            image_urls: Array.from({ length: 11 }, (_, i) => `https://cdn.example.com/${i}.jpg`),
          },
        ],
      }),
    });

    const res = await postBatch(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.results[0].error).toMatch(/at most 10 photos/);
  });

  it('POST /api/social/posts publishes and schedules mode=video for Facebook and Instagram', async () => {
    const supabase = makeSupabaseMock();
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1', supabase });
    mocks.publishFacebookVideoPost.mockResolvedValue({ id: 'fb_vid_1' });
    mocks.publishInstagramVideoPost.mockResolvedValue({
      id: 'ig_reel_1',
      permalink: 'https://www.instagram.com/reel/1/',
    });

    const req = new Request('https://app.test/api/social/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            platforms: ['facebook', 'instagram'],
            mode: 'video',
            video_url: 'https://cdn.example.com/tour.mp4',
            title: 'Office Design',
            caption: 'Full walkthrough',
          },
        ],
      }),
    });

    const res = await postBatch(req);
    expect(res.status).toBe(200);
    expect(mocks.publishFacebookVideoPost).toHaveBeenCalledWith({
      videoUrl: 'https://cdn.example.com/tour.mp4',
      title: 'Office Design',
      caption: 'Full walkthrough',
      scheduledAt: undefined,
    });
    expect(mocks.publishInstagramVideoPost).toHaveBeenCalledWith({
      videoUrl: 'https://cdn.example.com/tour.mp4',
      caption: 'Full walkthrough',
    });
  });
});
