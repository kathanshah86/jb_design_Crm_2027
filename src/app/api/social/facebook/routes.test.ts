import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  publishFacebookTextPost: vi.fn(),
  publishFacebookPhotoPost: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: mocks.requireRole,
}));

vi.mock('@/lib/social/facebook', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/social/facebook')>()),
  publishFacebookTextPost: mocks.publishFacebookTextPost,
  publishFacebookPhotoPost: mocks.publishFacebookPhotoPost,
}));

import { POST as postText } from './post-text/route';
import { POST as postPhoto } from './post-photo/route';
import { FacebookPostError } from '@/lib/social/facebook';

function jsonReq(url: string, body: unknown) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Facebook Page API routes', () => {
  beforeEach(() => {
    __resetRateLimitForTests();
    mocks.requireRole.mockReset();
    mocks.publishFacebookTextPost.mockReset();
    mocks.publishFacebookPhotoPost.mockReset();
    mocks.requireRole.mockResolvedValue({ userId: 'u-1', accountId: 'a-1' });
  });

  it('rejects unauthenticated and unauthorized users cleanly', async () => {
    mocks.requireRole.mockRejectedValueOnce(new UnauthorizedError());
    const r401 = await postText(
      jsonReq('https://app.test/api/social/facebook/post-text', { message: 'hi' }),
    );
    expect(r401.status).toBe(401);

    mocks.requireRole.mockRejectedValueOnce(new ForbiddenError());
    const r403 = await postPhoto(
      jsonReq('https://app.test/api/social/facebook/post-photo', {
        image_url: 'https://cdn.example.com/a.jpg',
      }),
    );
    expect(r403.status).toBe(403);
  });

  it('publishes text posts via /api/social/facebook/post-text', async () => {
    mocks.publishFacebookTextPost.mockResolvedValue({ id: '1582_1' });

    const res = await postText(
      jsonReq('https://app.test/api/social/facebook/post-text', {
        message: 'New project complete',
        link: 'https://jbdesign.in',
      }),
    );

    expect(res.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('agent');
    expect(mocks.publishFacebookTextPost).toHaveBeenCalledWith({
      message: 'New project complete',
      link: 'https://jbdesign.in',
      scheduledAt: undefined,
    });
    await expect(res.json()).resolves.toEqual({ success: true, id: '1582_1' });
  });

  it('publishes photo posts via /api/social/facebook/post-photo', async () => {
    mocks.publishFacebookPhotoPost.mockResolvedValue({
      id: 'photo-1',
      post_id: '1582_2',
    });

    const res = await postPhoto(
      jsonReq('https://app.test/api/social/facebook/post-photo', {
        image_url: 'https://cdn.example.com/kitchen.jpg',
        caption: 'Modular kitchen',
      }),
    );

    expect(res.status).toBe(200);
    expect(mocks.publishFacebookPhotoPost).toHaveBeenCalledWith({
      imageUrl: 'https://cdn.example.com/kitchen.jpg',
      caption: 'Modular kitchen',
      scheduledAt: undefined,
    });
    await expect(res.json()).resolves.toEqual({
      success: true,
      id: 'photo-1',
      post_id: '1582_2',
    });
  });

  it('forwards optional scheduled_at timestamp on /post-text and /post-photo', async () => {
    const scheduledIso = '2026-12-30T10:00:00.000Z';
    mocks.publishFacebookTextPost.mockResolvedValue({
      id: '1582_sched',
      scheduled: true,
      scheduled_for: scheduledIso,
    });

    const res = await postText(
      jsonReq('https://app.test/api/social/facebook/post-text', {
        message: 'Scheduled post',
        scheduled_at: scheduledIso,
      }),
    );

    expect(res.status).toBe(200);
    expect(mocks.publishFacebookTextPost).toHaveBeenCalledWith({
      message: 'Scheduled post',
      link: undefined,
      scheduledAt: scheduledIso,
    });
  });

  it('returns clean JSON error payloads when Meta rejects a post', async () => {
    mocks.publishFacebookPhotoPost.mockRejectedValue(
      new FacebookPostError('Invalid image URL', 400, { code: 324, subcode: 2069019 }),
    );

    const res = await postPhoto(
      jsonReq('https://app.test/api/social/facebook/post-photo', {
        image_url: 'https://cdn.example.com/bad.jpg',
      }),
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: 'Invalid image URL',
      code: 324,
      subcode: 2069019,
    });
  });
});
