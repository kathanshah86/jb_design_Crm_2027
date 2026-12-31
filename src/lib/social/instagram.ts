import {
  FacebookPostError,
  MAX_PHOTOS_PER_POST,
  getFacebookConfig,
  parseAndThrowMetaError,
  validateDeliverableHttpsUrl,
  validatePhotoUrls,
} from '@/lib/social/facebook';

const META_REQUEST_TIMEOUT_MS = 15_000;
const CONTAINER_POLL_INTERVAL_MS = 1_500;
const CONTAINER_POLL_MAX_ATTEMPTS = 5;

export const MAX_INSTAGRAM_PHOTOS_PER_POST = MAX_PHOTOS_PER_POST;

export interface InstagramPublishResult {
  id: string;
  permalink?: string;
}

/**
 * Resolve the Instagram Business Account ID either from `IG_ACCOUNT_ID` or by
 * reading `instagram_business_account` off the connected Facebook Page.
 */
export async function resolveInstagramAccountId(): Promise<string> {
  const configured = process.env.IG_ACCOUNT_ID?.trim();
  if (configured) return configured;

  const { pageId, systemUserToken, graphVersion } = getFacebookConfig();
  let res: Response;
  try {
    res = await fetch(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(pageId)}?fields=instagram_business_account{id,username}`,
      {
        headers: { Authorization: `Bearer ${systemUserToken}` },
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      },
    );
  } catch (err) {
    console.error('[social/instagram] Failed to reach Meta Graph API:', {
      message: err instanceof Error ? err.message : String(err),
    });
    throw new FacebookPostError('Unable to reach Instagram Graph API.', 502);
  }

  if (!res.ok) {
    await parseAndThrowMetaError(
      res,
      `Failed to resolve Instagram account (HTTP ${res.status}).`,
    );
  }

  const data = (await res.json().catch(() => null)) as {
    instagram_business_account?: { id?: string };
  } | null;
  const igId = data?.instagram_business_account?.id?.trim();
  if (!igId) {
    throw new FacebookPostError(
      'No Instagram Business Account is linked to Facebook Page JB Design (or the System User token needs instagram_basic + instagram_content_publish permissions).',
      400,
    );
  }
  return igId;
}

async function waitForInstagramContainerReady(
  graphVersion: string,
  creationId: string,
  accessToken: string,
  maxAttempts = CONTAINER_POLL_MAX_ATTEMPTS,
  intervalMs = CONTAINER_POLL_INTERVAL_MS,
): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    const res = await fetch(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(creationId)}?fields=status_code`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      },
    );
    if (!res.ok) return;
    const data = (await res.json().catch(() => null)) as {
      status_code?: string;
    } | null;
    if (
      !data?.status_code ||
      data.status_code === 'FINISHED' ||
      data.status_code === 'PUBLISHED'
    ) {
      return;
    }
    if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
      throw new FacebookPostError(
        `Instagram media container failed with status ${data.status_code}.`,
        502,
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function createInstagramMediaContainer(args: {
  graphVersion: string;
  igUserId: string;
  accessToken: string;
  payload: Record<string, unknown>;
  fallbackError: string;
  maxPollAttempts?: number;
  pollIntervalMs?: number;
}): Promise<string> {
  let createRes: Response;
  try {
    createRes = await fetch(
      `https://graph.facebook.com/${args.graphVersion}/${encodeURIComponent(args.igUserId)}/media`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...args.payload,
          access_token: args.accessToken,
        }),
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      },
    );
  } catch (err) {
    console.error('[social/instagram] Media container creation failed:', {
      message: err instanceof Error ? err.message : String(err),
    });
    throw new FacebookPostError('Unable to reach Instagram Graph API.', 502);
  }

  if (!createRes.ok) {
    await parseAndThrowMetaError(createRes, args.fallbackError);
  }

  const containerData = (await createRes.json().catch(() => null)) as {
    id?: unknown;
  } | null;
  if (typeof containerData?.id !== 'string' || !containerData.id) {
    throw new FacebookPostError(
      'Instagram did not return a media container ID.',
      502,
    );
  }

  await waitForInstagramContainerReady(
    args.graphVersion,
    containerData.id,
    args.accessToken,
    args.maxPollAttempts,
    args.pollIntervalMs,
  );
  return containerData.id;
}

async function publishInstagramContainer(args: {
  graphVersion: string;
  igUserId: string;
  accessToken: string;
  creationId: string;
}): Promise<InstagramPublishResult> {
  let publishRes: Response;
  try {
    publishRes = await fetch(
      `https://graph.facebook.com/${args.graphVersion}/${encodeURIComponent(args.igUserId)}/media_publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          creation_id: args.creationId,
          access_token: args.accessToken,
        }),
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      },
    );
  } catch (err) {
    console.error('[social/instagram] Media publish failed:', {
      message: err instanceof Error ? err.message : String(err),
    });
    throw new FacebookPostError('Unable to reach Instagram Graph API.', 502);
  }

  if (!publishRes.ok) {
    await parseAndThrowMetaError(
      publishRes,
      'Failed to publish Instagram post.',
    );
  }

  const published = (await publishRes.json().catch(() => null)) as {
    id?: unknown;
  } | null;
  if (typeof published?.id !== 'string' || !published.id) {
    throw new FacebookPostError(
      'Instagram did not return a published media ID.',
      502,
    );
  }

  let permalink: string | undefined;
  try {
    const infoRes = await fetch(
      `https://graph.facebook.com/${args.graphVersion}/${encodeURIComponent(published.id)}?fields=permalink`,
      {
        headers: { Authorization: `Bearer ${args.accessToken}` },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (infoRes.ok) {
      const info = (await infoRes.json().catch(() => null)) as {
        permalink?: unknown;
      } | null;
      if (typeof info?.permalink === 'string' && info.permalink) {
        permalink = info.permalink;
      }
    }
  } catch {
    // Optional metadata
  }

  return { id: published.id, ...(permalink ? { permalink } : {}) };
}

export interface PublishInstagramPhotoArgs {
  imageUrl: string;
  caption?: string;
}

export interface PublishInstagramMultiPhotoArgs {
  imageUrls: string[];
  caption?: string;
}

/**
 * Publish 1 to 10 photos in a single Instagram post.
 * A single image uses a standard image container; 2–10 images create a
 * `CAROUSEL` container referencing child item containers.
 */
export async function publishInstagramMultiPhotoPost(
  args: PublishInstagramMultiPhotoArgs,
): Promise<InstagramPublishResult> {
  const validatedUrls = await validatePhotoUrls(
    args.imageUrls,
    MAX_INSTAGRAM_PHOTOS_PER_POST,
  );
  const { systemUserToken, graphVersion } = getFacebookConfig();
  const igUserId = await resolveInstagramAccountId();
  const trimmedCaption = args.caption?.trim();

  if (validatedUrls.length === 1) {
    const payload: Record<string, unknown> = { image_url: validatedUrls[0] };
    if (trimmedCaption) payload.caption = trimmedCaption;
    const creationId = await createInstagramMediaContainer({
      graphVersion,
      igUserId,
      accessToken: systemUserToken,
      payload,
      fallbackError: 'Failed to create Instagram media container.',
    });
    return publishInstagramContainer({
      graphVersion,
      igUserId,
      accessToken: systemUserToken,
      creationId,
    });
  }

  const childIds: string[] = [];
  for (const url of validatedUrls) {
    const childId = await createInstagramMediaContainer({
      graphVersion,
      igUserId,
      accessToken: systemUserToken,
      payload: { image_url: url, is_carousel_item: true },
      fallbackError: 'Failed to create Instagram carousel item container.',
    });
    childIds.push(childId);
  }

  const carouselPayload: Record<string, unknown> = {
    media_type: 'CAROUSEL',
    children: childIds,
  };
  if (trimmedCaption) carouselPayload.caption = trimmedCaption;

  const carouselId = await createInstagramMediaContainer({
    graphVersion,
    igUserId,
    accessToken: systemUserToken,
    payload: carouselPayload,
    fallbackError: 'Failed to create Instagram carousel container.',
  });

  return publishInstagramContainer({
    graphVersion,
    igUserId,
    accessToken: systemUserToken,
    creationId: carouselId,
  });
}

export interface PublishInstagramVideoArgs {
  videoUrl: string;
  caption?: string;
  shareToFeed?: boolean;
}

/**
 * Publish a Video / Reel to the linked Instagram Business Account via
 * Meta's `media_type: 'REELS'` container + status poll + `media_publish`.
 */
export async function publishInstagramVideoPost(
  args: PublishInstagramVideoArgs,
): Promise<InstagramPublishResult> {
  const validatedUrl = await validateDeliverableHttpsUrl(
    args.videoUrl,
    'video_url',
  );
  const { systemUserToken, graphVersion } = getFacebookConfig();
  const igUserId = await resolveInstagramAccountId();
  const trimmedCaption = args.caption?.trim();

  const payload: Record<string, unknown> = {
    media_type: 'REELS',
    video_url: validatedUrl,
    share_to_feed: args.shareToFeed ?? true,
  };
  if (trimmedCaption) payload.caption = trimmedCaption;

  const creationId = await createInstagramMediaContainer({
    graphVersion,
    igUserId,
    accessToken: systemUserToken,
    payload,
    fallbackError: 'Failed to create Instagram Reels video container.',
    maxPollAttempts: 15,
    pollIntervalMs: 2_000,
  });

  return publishInstagramContainer({
    graphVersion,
    igUserId,
    accessToken: systemUserToken,
    creationId,
  });
}

/**
 * Publish a Photo + optional Caption post to the linked Instagram Business
 * Account using Meta's two-step Container -> Publish API.
 */
export async function publishInstagramPhotoPost(
  args: PublishInstagramPhotoArgs,
): Promise<InstagramPublishResult> {
  if (!args.imageUrl.trim()) {
    throw new FacebookPostError("'image_url' is required for Instagram posts.", 400);
  }
  return publishInstagramMultiPhotoPost({
    imageUrls: [args.imageUrl],
    caption: args.caption,
  });
}
