import { isDeliverableUrl } from '@/lib/webhooks/ssrf';

const DEFAULT_GRAPH_VERSION = 'v21.0';
const TOKEN_CACHE_TTL_MS = 60 * 60 * 1000;
const META_REQUEST_TIMEOUT_MS = 15_000;
const MIN_FB_SCHEDULE_LEAD_SECONDS = 10 * 60;
const MAX_FB_SCHEDULE_LEAD_SECONDS = 30 * 24 * 60 * 60;
export const MAX_PHOTOS_PER_POST = 10;

interface CachedPageToken {
  cacheKey: string;
  token: string;
  expiresAt: number;
}

let cachedPageToken: CachedPageToken | null = null;

/** Test helper: clears the cached Page Access Token between unit tests. */
export function __resetFacebookTokenCacheForTests(): void {
  cachedPageToken = null;
}

/**
 * Structured error thrown when Facebook / Instagram Graph API validation
 * or publishing fails. Never includes raw access tokens.
 */
export class FacebookPostError extends Error {
  readonly status: number;
  readonly code?: number;
  readonly subcode?: number;
  readonly fbtraceId?: string;

  constructor(
    message: string,
    status: number,
    meta?: { code?: number; subcode?: number; fbtraceId?: string },
  ) {
    super(message);
    this.name = 'FacebookPostError';
    this.status = status;
    this.code = meta?.code;
    this.subcode = meta?.subcode;
    this.fbtraceId = meta?.fbtraceId;
  }
}

export interface FacebookConfig {
  pageId: string;
  systemUserToken: string;
  graphVersion: string;
}

export function getFacebookConfig(): FacebookConfig {
  const pageId = process.env.FB_PAGE_ID?.trim();
  const systemUserToken = process.env.FB_SYSTEM_USER_TOKEN?.trim();
  const graphVersion =
    process.env.FB_GRAPH_API_VERSION?.trim() || DEFAULT_GRAPH_VERSION;

  if (!pageId || !systemUserToken) {
    throw new FacebookPostError(
      'Facebook integration is not configured on the server.',
      500,
    );
  }
  if (!/^v\d+\.\d+$/.test(graphVersion)) {
    throw new FacebookPostError(
      'Invalid FB_GRAPH_API_VERSION configuration.',
      500,
    );
  }

  return { pageId, systemUserToken, graphVersion };
}

interface MetaErrorPayload {
  error?: {
    message?: unknown;
    type?: unknown;
    code?: unknown;
    error_subcode?: unknown;
    fbtrace_id?: unknown;
  };
}

export async function parseAndThrowMetaError(
  response: Response,
  fallbackMessage: string,
): Promise<never> {
  const body = (await response.json().catch(() => null)) as MetaErrorPayload | null;
  const errObj = body?.error;
  const message =
    typeof errObj?.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : fallbackMessage;
  const code = typeof errObj?.code === 'number' ? errObj.code : undefined;
  const subcode =
    typeof errObj?.error_subcode === 'number'
      ? errObj.error_subcode
      : undefined;
  const fbtraceId =
    typeof errObj?.fbtrace_id === 'string' ? errObj.fbtrace_id : undefined;

  console.error('[social/meta] Meta Graph API error:', {
    httpStatus: response.status,
    type: typeof errObj?.type === 'string' ? errObj.type : undefined,
    code,
    subcode,
    message,
    fbtraceId,
  });

  // Never forward 401/403 from Meta as a 401 to the CRM frontend (401 on a
  // dashboard route looks like an expired Supabase session). Map Meta auth
  // rejections to 502 Bad Gateway while keeping client 400 validation errors.
  const mappedStatus = response.status === 400 ? 400 : 502;
  throw new FacebookPostError(message, mappedStatus, {
    code,
    subcode,
    fbtraceId,
  });
}

/**
 * Resolve the JB Design Facebook Page Access Token from the configured
 * System User token, using an in-memory cache with a 1-hour TTL.
 */
export async function getFacebookPageAccessToken(
  forceRefresh = false,
): Promise<string> {
  const { pageId, systemUserToken, graphVersion } = getFacebookConfig();
  const cacheKey = `${graphVersion}:${pageId}:${systemUserToken}`;

  if (
    !forceRefresh &&
    cachedPageToken &&
    cachedPageToken.cacheKey === cacheKey &&
    cachedPageToken.expiresAt > Date.now()
  ) {
    return cachedPageToken.token;
  }

  let res: Response;
  try {
    res = await fetch(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(pageId)}?fields=access_token`,
      {
        headers: { Authorization: `Bearer ${systemUserToken}` },
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      },
    );
  } catch (err) {
    console.error('[social/facebook] Failed to reach Meta Graph API:', {
      message: err instanceof Error ? err.message : String(err),
    });
    throw new FacebookPostError(
      'Unable to reach Facebook Graph API.',
      502,
    );
  }

  if (!res.ok) {
    await parseAndThrowMetaError(
      res,
      `Failed to fetch Facebook Page Access Token (HTTP ${res.status}).`,
    );
  }

  const data = (await res.json().catch(() => null)) as {
    access_token?: unknown;
  } | null;
  if (typeof data?.access_token !== 'string' || !data.access_token.trim()) {
    throw new FacebookPostError(
      'Facebook did not return a Page Access Token for this page.',
      502,
    );
  }

  const token = data.access_token.trim();
  cachedPageToken = {
    cacheKey,
    token,
    expiresAt: Date.now() + TOKEN_CACHE_TTL_MS,
  };
  return token;
}

export interface FacebookPublishResult {
  id: string;
  post_id?: string;
  scheduled?: boolean;
  scheduled_for?: string;
}

async function withPageTokenRetry<T>(
  run: (pageToken: string, config: FacebookConfig) => Promise<Response>,
  parseSuccess: (json: unknown) => T,
  fallbackErrorMessage: string,
): Promise<T> {
  const config = getFacebookConfig();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pageToken = await getFacebookPageAccessToken(attempt > 0);
    let res: Response;
    try {
      res = await run(pageToken, config);
    } catch (err) {
      console.error('[social/facebook] Graph API request failed:', {
        message: err instanceof Error ? err.message : String(err),
      });
      throw new FacebookPostError(
        'Unable to reach Facebook Graph API.',
        502,
      );
    }

    if (res.ok) {
      const json = (await res.json().catch(() => null)) as unknown;
      return parseSuccess(json);
    }

    try {
      await parseAndThrowMetaError(res, fallbackErrorMessage);
    } catch (err) {
      if (
        attempt === 0 &&
        err instanceof FacebookPostError &&
        err.code === 190
      ) {
        cachedPageToken = null;
        continue;
      }
      throw err;
    }
  }

  throw new FacebookPostError(fallbackErrorMessage, 502);
}

/**
 * Validate and convert an ISO/epoch schedule time into Meta's Unix timestamp
 * (seconds). Meta's Facebook Page API requires native scheduled posts to be
 * between 10 minutes and 30 days in the future.
 */
export function resolveFacebookScheduleTimestamp(
  scheduledAt: string | number | Date,
): { unixSeconds: number; iso: string } {
  const date =
    scheduledAt instanceof Date
      ? scheduledAt
      : typeof scheduledAt === 'number'
        ? new Date(scheduledAt < 1e12 ? scheduledAt * 1000 : scheduledAt)
        : new Date(scheduledAt);

  if (Number.isNaN(date.getTime())) {
    throw new FacebookPostError(
      'Invalid scheduled date/time.',
      400,
    );
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const unixSeconds = Math.floor(date.getTime() / 1000);
  const lead = unixSeconds - nowSeconds;

  if (lead < MIN_FB_SCHEDULE_LEAD_SECONDS) {
    throw new FacebookPostError(
      'Facebook scheduled time must be at least 10 minutes in the future (or choose Publish Now).',
      400,
    );
  }
  if (lead > MAX_FB_SCHEDULE_LEAD_SECONDS) {
    throw new FacebookPostError(
      'Facebook scheduled time must be within 30 days from now.',
      400,
    );
  }

  return { unixSeconds, iso: new Date(unixSeconds * 1000).toISOString() };
}

async function postToFacebookEdge(
  edge: 'feed' | 'photos' | 'videos',
  payload: Record<string, string | number | boolean>,
  scheduledFor?: string,
): Promise<FacebookPublishResult> {
  return withPageTokenRetry(
    (pageToken, config) =>
      fetch(
        `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.pageId)}/${edge}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...payload,
            access_token: pageToken,
          }),
          signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
        },
      ),
    (raw) => {
      const data = raw as { id?: unknown; post_id?: unknown } | null;
      if (typeof data?.id !== 'string' || !data.id) {
        throw new FacebookPostError(
          'Facebook did not return a post ID.',
          502,
        );
      }
      return {
        id: data.id,
        ...(typeof data.post_id === 'string' && data.post_id
          ? { post_id: data.post_id }
          : {}),
        ...(scheduledFor
          ? { scheduled: true, scheduled_for: scheduledFor }
          : {}),
      };
    },
    'Facebook post failed.',
  );
}

export function validateHttpUrl(
  raw: string,
  fieldName: string,
  httpsOnly = false,
): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FacebookPostError(`'${fieldName}' must be a valid URL.`, 400);
  }
  const allowed = httpsOnly ? ['https:'] : ['http:', 'https:'];
  if (!allowed.includes(parsed.protocol)) {
    throw new FacebookPostError(
      httpsOnly
        ? `'${fieldName}' must be an HTTPS URL.`
        : `'${fieldName}' must use http or https.`,
      400,
    );
  }
  return parsed.toString();
}

export interface PublishFacebookTextArgs {
  message: string;
  link?: string;
  scheduledAt?: string;
}

/**
 * Publish (or natively schedule) a text / link post to the configured
 * Facebook Page.
 */
export async function publishFacebookTextPost(
  args: PublishFacebookTextArgs,
): Promise<FacebookPublishResult> {
  const message = args.message.trim();
  if (!message) {
    throw new FacebookPostError("'message' is required.", 400);
  }

  const payload: Record<string, string | number | boolean> = { message };
  if (args.link && args.link.trim()) {
    payload.link = validateHttpUrl(args.link, 'link', false);
  }

  let scheduledFor: string | undefined;
  if (args.scheduledAt && args.scheduledAt.trim()) {
    const sched = resolveFacebookScheduleTimestamp(args.scheduledAt.trim());
    payload.published = false;
    payload.scheduled_publish_time = sched.unixSeconds;
    scheduledFor = sched.iso;
  }

  return postToFacebookEdge('feed', payload, scheduledFor);
}

export interface PublishFacebookPhotoArgs {
  imageUrl: string;
  caption?: string;
  scheduledAt?: string;
}

export interface PublishFacebookMultiPhotoArgs {
  imageUrls: string[];
  caption?: string;
  scheduledAt?: string;
}

export interface PublishFacebookVideoArgs {
  videoUrl: string;
  title?: string;
  caption?: string;
  scheduledAt?: string;
}

/**
 * Validate a single public HTTPS media URL (image, GIF, or video) against SSRF rules.
 */
export async function validateDeliverableHttpsUrl(
  rawUrl: string,
  fieldName: string,
): Promise<string> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new FacebookPostError(`'${fieldName}' is required.`, 400);
  }
  const validatedUrl = validateHttpUrl(trimmed, fieldName, true);
  if (!(await isDeliverableUrl(validatedUrl))) {
    throw new FacebookPostError(
      `'${fieldName}' must be a publicly reachable HTTPS URL.`,
      400,
    );
  }
  return validatedUrl;
}

/**
 * Validate 1..maxCount photo URLs for HTTPS and SSRF/reachability.
 */
export async function validatePhotoUrls(
  rawUrls: string[],
  maxCount = MAX_PHOTOS_PER_POST,
): Promise<string[]> {
  const cleaned = rawUrls.map((u) => u.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    throw new FacebookPostError("'image_url' is required.", 400);
  }
  if (cleaned.length > maxCount) {
    throw new FacebookPostError(
      `Meta allows at most ${maxCount} photos per post.`,
      400,
    );
  }

  const fieldName = cleaned.length > 1 ? 'image_urls' : 'image_url';
  const validatedUrls = cleaned.map((u) => validateHttpUrl(u, fieldName, true));
  const deliverable = await Promise.all(
    validatedUrls.map((u) => isDeliverableUrl(u)),
  );
  if (deliverable.some((ok) => !ok)) {
    throw new FacebookPostError(
      cleaned.length > 1
        ? "Every URL in 'image_urls' must be a publicly reachable HTTPS URL."
        : "'image_url' must be a publicly reachable HTTPS URL.",
      400,
    );
  }
  return validatedUrls;
}

/**
 * Publish (or natively schedule) a video / Reel post to the configured
 * Facebook Page via `/{pageId}/videos` using a public HTTPS `file_url`.
 */
export async function publishFacebookVideoPost(
  args: PublishFacebookVideoArgs,
): Promise<FacebookPublishResult> {
  const validatedUrl = await validateDeliverableHttpsUrl(
    args.videoUrl,
    'video_url',
  );

  const payload: Record<string, string | number | boolean> = {
    file_url: validatedUrl,
  };
  if (args.title && args.title.trim()) {
    payload.title = args.title.trim();
  }
  if (args.caption && args.caption.trim()) {
    payload.description = args.caption.trim();
  }

  let scheduledFor: string | undefined;
  if (args.scheduledAt && args.scheduledAt.trim()) {
    const sched = resolveFacebookScheduleTimestamp(args.scheduledAt.trim());
    payload.published = false;
    payload.scheduled_publish_time = sched.unixSeconds;
    scheduledFor = sched.iso;
  }

  return postToFacebookEdge('videos', payload, scheduledFor);
}

/**
 * Publish (or natively schedule) a single photo + optional caption post to the
 * configured Facebook Page using a publicly reachable HTTPS image URL.
 */
export async function publishFacebookPhotoPost(
  args: PublishFacebookPhotoArgs,
): Promise<FacebookPublishResult> {
  const [validatedUrl] = await validatePhotoUrls([args.imageUrl], 1);

  const payload: Record<string, string | number | boolean> = { url: validatedUrl };
  if (args.caption && args.caption.trim()) {
    payload.caption = args.caption.trim();
  }

  let scheduledFor: string | undefined;
  if (args.scheduledAt && args.scheduledAt.trim()) {
    const sched = resolveFacebookScheduleTimestamp(args.scheduledAt.trim());
    payload.published = false;
    payload.scheduled_publish_time = sched.unixSeconds;
    scheduledFor = sched.iso;
  }

  return postToFacebookEdge('photos', payload, scheduledFor);
}

/**
 * Publish (or natively schedule) 1 to 10 photos in one Facebook Page post.
 * Single photo uses `/{pageId}/photos`; multiple photos upload unpublished
 * photos first and attach them via `attached_media` on `/{pageId}/feed`.
 */
export async function publishFacebookMultiPhotoPost(
  args: PublishFacebookMultiPhotoArgs,
): Promise<FacebookPublishResult> {
  const validatedUrls = await validatePhotoUrls(
    args.imageUrls,
    MAX_PHOTOS_PER_POST,
  );
  if (validatedUrls.length === 1) {
    return publishFacebookPhotoPost({
      imageUrl: validatedUrls[0],
      caption: args.caption,
      scheduledAt: args.scheduledAt,
    });
  }

  let scheduledFor: string | undefined;
  let scheduledUnix: number | undefined;
  if (args.scheduledAt && args.scheduledAt.trim()) {
    const sched = resolveFacebookScheduleTimestamp(args.scheduledAt.trim());
    scheduledFor = sched.iso;
    scheduledUnix = sched.unixSeconds;
  }

  const uploadedMediaIds: string[] = [];
  for (const url of validatedUrls) {
    const photoId = await withPageTokenRetry(
      (pageToken, config) =>
        fetch(
          `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.pageId)}/photos`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url,
              published: false,
              access_token: pageToken,
            }),
            signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
          },
        ),
      (raw) => {
        const data = raw as { id?: unknown } | null;
        if (typeof data?.id !== 'string' || !data.id) {
          throw new FacebookPostError(
            'Facebook did not return a photo ID while attaching media.',
            502,
          );
        }
        return data.id;
      },
      'Failed to upload photo to Facebook.',
    );
    uploadedMediaIds.push(photoId);
  }

  const feedPayload: Record<string, unknown> = {
    attached_media: uploadedMediaIds.map((media_fbid) => ({ media_fbid })),
  };
  if (args.caption && args.caption.trim()) {
    feedPayload.message = args.caption.trim();
  }
  if (scheduledUnix !== undefined) {
    feedPayload.published = false;
    feedPayload.scheduled_publish_time = scheduledUnix;
  }

  return withPageTokenRetry(
    (pageToken, config) =>
      fetch(
        `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.pageId)}/feed`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...feedPayload,
            access_token: pageToken,
          }),
          signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
        },
      ),
    (raw) => {
      const data = raw as { id?: unknown } | null;
      if (typeof data?.id !== 'string' || !data.id) {
        throw new FacebookPostError('Facebook did not return a post ID.', 502);
      }
      return {
        id: data.id,
        ...(scheduledFor ? { scheduled: true, scheduled_for: scheduledFor } : {}),
      };
    },
    'Facebook multi-photo post failed.',
  );
}

export interface RemoteFacebookPost {
  id: string;
  message: string;
  createdAt?: string;
  scheduledFor?: string;
  imageUrl?: string;
  imageUrls?: string[];
  mediaType?: 'text' | 'photo' | 'video';
  permalinkUrl?: string;
  status: 'scheduled' | 'published';
}

interface RawMetaAttachmentNode {
  media_type?: string;
  media?: { image?: { src?: string } };
  subattachments?: { data?: Array<{ media?: { image?: { src?: string } } }> };
}

interface RawMetaPostItem {
  id?: string;
  message?: string;
  created_time?: string;
  scheduled_publish_time?: number;
  full_picture?: string;
  permalink_url?: string;
  attachments?: { data?: RawMetaAttachmentNode[] };
}

function extractAttachmentImages(item: RawMetaPostItem): string[] {
  const urls: string[] = [];
  for (const att of item.attachments?.data ?? []) {
    for (const sub of att.subattachments?.data ?? []) {
      const src = sub.media?.image?.src;
      if (src && !urls.includes(src)) urls.push(src);
    }
    const topSrc = att.media?.image?.src;
    if (urls.length === 0 && topSrc && !urls.includes(topSrc)) {
      urls.push(topSrc);
    }
  }
  if (urls.length === 0 && item.full_picture) {
    urls.push(item.full_picture);
  }
  return urls;
}

/**
 * Fetch scheduled and recently published posts directly from the configured
 * Facebook Page so the CRM queue reflects Meta's live state.
 */
export async function listFacebookPagePosts(): Promise<{
  scheduled: RemoteFacebookPost[];
  published: RemoteFacebookPost[];
}> {
  const attFields = 'attachments{media_type,media{image{src}},subattachments{media{image{src}}}}';
  const fields = `id,message,created_time,scheduled_publish_time,full_picture,permalink_url,${attFields}`;
  const [schedRaw, pubRaw] = await Promise.all([
    withPageTokenRetry(
      (pageToken, config) =>
        fetch(
          `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.pageId)}/scheduled_posts?fields=${fields}&limit=25&access_token=${encodeURIComponent(pageToken)}`,
          { signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS) },
        ),
      (raw) => ((raw as { data?: RawMetaPostItem[] } | null)?.data ?? []),
      'Failed to load scheduled Facebook posts.',
    ),
    withPageTokenRetry(
      (pageToken, config) =>
        fetch(
          `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.pageId)}/posts?fields=id,message,created_time,full_picture,permalink_url,${attFields}&limit=15&access_token=${encodeURIComponent(pageToken)}`,
          { signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS) },
        ),
      (raw) => ((raw as { data?: RawMetaPostItem[] } | null)?.data ?? []),
      'Failed to load published Facebook posts.',
    ),
  ]);

  const toRemote = (
    item: RawMetaPostItem,
    status: 'scheduled' | 'published',
  ): RemoteFacebookPost | null => {
    if (!item.id) return null;
    const imageUrls = extractAttachmentImages(item);
    const rawType = item.attachments?.data?.[0]?.media_type?.toLowerCase();
    const mediaType: 'text' | 'photo' | 'video' | undefined =
      rawType === 'video'
        ? 'video'
        : rawType === 'photo' || rawType === 'album'
          ? 'photo'
          : undefined;
    return {
      id: item.id,
      message: item.message ?? '',
      createdAt: item.created_time,
      scheduledFor: item.scheduled_publish_time
        ? new Date(item.scheduled_publish_time * 1000).toISOString()
        : undefined,
      imageUrl: item.full_picture ?? imageUrls[0],
      ...(imageUrls.length > 0 ? { imageUrls } : {}),
      ...(mediaType ? { mediaType } : {}),
      permalinkUrl: item.permalink_url,
      status,
    };
  };

  return {
    scheduled: schedRaw
      .map((i) => toRemote(i, 'scheduled'))
      .filter((i): i is RemoteFacebookPost => i !== null),
    published: pubRaw
      .map((i) => toRemote(i, 'published'))
      .filter((i): i is RemoteFacebookPost => i !== null),
  };
}

function validateMetaObjectId(rawId: string): string {
  const id = rawId.trim();
  if (!/^\d+(?:_\d+)?$/.test(id)) {
    throw new FacebookPostError('Invalid Facebook post ID.', 400);
  }
  return id;
}

/** Publish an existing unpublished/scheduled Facebook post immediately. */
export async function publishFacebookScheduledPostNow(
  rawPostId: string,
): Promise<{ success: boolean }> {
  const postId = validateMetaObjectId(rawPostId);
  return withPageTokenRetry(
    (pageToken, config) =>
      fetch(
        `https://graph.facebook.com/${config.graphVersion}/${postId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_published: true, access_token: pageToken }),
          signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
        },
      ),
    () => ({ success: true }),
    'Failed to publish scheduled Facebook post.',
  );
}

/** Delete/cancel a Facebook post (scheduled or published). */
export async function deleteFacebookPagePost(
  rawPostId: string,
): Promise<{ success: boolean }> {
  const postId = validateMetaObjectId(rawPostId);
  return withPageTokenRetry(
    (pageToken, config) =>
      fetch(
        `https://graph.facebook.com/${config.graphVersion}/${postId}?access_token=${encodeURIComponent(pageToken)}`,
        {
          method: 'DELETE',
          signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
        },
      ),
    () => ({ success: true }),
    'Failed to delete Facebook post.',
  );
}

export interface SocialConnectionsStatus {
  facebook: {
    connected: boolean;
    pageId?: string;
    pageName?: string;
    error?: string;
  };
  instagram: {
    connected: boolean;
    accountId?: string;
    username?: string;
    missingReason?: string;
  };
}

/**
 * Inspect live connection status for both the configured Facebook Page and
 * its linked Instagram Business Account.
 */
export async function getSocialConnectionsStatus(): Promise<SocialConnectionsStatus> {
  let config: FacebookConfig;
  try {
    config = getFacebookConfig();
  } catch (err) {
    return {
      facebook: {
        connected: false,
        error: err instanceof Error ? err.message : 'Not configured',
      },
      instagram: {
        connected: false,
        missingReason: 'Configure Facebook credentials first.',
      },
    };
  }

  try {
    const res = await fetch(
      `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.pageId)}?fields=id,name,instagram_business_account{id,username}`,
      {
        headers: { Authorization: `Bearer ${config.systemUserToken}` },
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      },
    );
    const data = (await res.json().catch(() => null)) as {
      id?: string;
      name?: string;
      instagram_business_account?: { id?: string; username?: string };
      error?: { message?: string };
    } | null;

    if (!res.ok || !data?.id) {
      return {
        facebook: {
          connected: false,
          pageId: config.pageId,
          error: data?.error?.message || `HTTP ${res.status}`,
        },
        instagram: {
          connected: false,
          missingReason: 'Facebook connection check failed.',
        },
      };
    }

    const envIgId = process.env.IG_ACCOUNT_ID?.trim();
    const linkedIgId = data.instagram_business_account?.id;
    const igId = envIgId || linkedIgId;

    return {
      facebook: {
        connected: true,
        pageId: data.id,
        pageName: data.name || 'JB Design',
      },
      instagram: igId
        ? {
            connected: true,
            accountId: igId,
            username: data.instagram_business_account?.username,
          }
        : {
            connected: false,
            missingReason:
              'Link your Instagram Business Account to this Facebook Page and grant instagram_basic + instagram_content_publish permissions to your System User token (or set IG_ACCOUNT_ID).',
          },
    };
  } catch (err) {
    return {
      facebook: {
        connected: false,
        pageId: config.pageId,
        error: err instanceof Error ? err.message : 'Network error',
      },
      instagram: {
        connected: false,
        missingReason: 'Unable to reach Meta Graph API.',
      },
    };
  }
}
