import { isDeliverableUrl } from '@/lib/webhooks/ssrf';

const DEFAULT_GRAPH_VERSION = 'v21.0';
const TOKEN_CACHE_TTL_MS = 60 * 60 * 1000;
const META_REQUEST_TIMEOUT_MS = 15_000;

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
 * Structured error thrown when Facebook Graph API validation or publishing
 * fails. Never includes raw access tokens.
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

interface FacebookConfig {
  pageId: string;
  systemUserToken: string;
  graphVersion: string;
}

function getFacebookConfig(): FacebookConfig {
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

async function parseAndThrowMetaError(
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

  console.error('[social/facebook] Meta Graph API error:', {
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
}

async function postToFacebookEdge(
  edge: 'feed' | 'photos',
  payload: Record<string, string>,
): Promise<FacebookPublishResult> {
  const { pageId, graphVersion } = getFacebookConfig();
  const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(pageId)}/${edge}`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pageToken = await getFacebookPageAccessToken(attempt > 0);
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          access_token: pageToken,
        }),
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      console.error('[social/facebook] Publish request failed:', {
        edge,
        message: err instanceof Error ? err.message : String(err),
      });
      throw new FacebookPostError(
        'Unable to reach Facebook Graph API.',
        502,
      );
    }

    if (res.ok) {
      const data = (await res.json().catch(() => null)) as {
        id?: unknown;
        post_id?: unknown;
      } | null;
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
      };
    }

    try {
      await parseAndThrowMetaError(
        res,
        `Facebook post failed (HTTP ${res.status}).`,
      );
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

  throw new FacebookPostError('Facebook post failed.', 502);
}

function validateHttpUrl(raw: string, fieldName: string, httpsOnly = false): string {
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
}

/**
 * Publish a text (or text + link) post to the configured Facebook Page.
 */
export async function publishFacebookTextPost(
  args: PublishFacebookTextArgs,
): Promise<FacebookPublishResult> {
  const message = args.message.trim();
  if (!message) {
    throw new FacebookPostError("'message' is required.", 400);
  }

  const payload: Record<string, string> = { message };
  if (args.link && args.link.trim()) {
    payload.link = validateHttpUrl(args.link, 'link', false);
  }

  return postToFacebookEdge('feed', payload);
}

export interface PublishFacebookPhotoArgs {
  imageUrl: string;
  caption?: string;
}

/**
 * Publish a photo + optional caption post to the configured Facebook Page
 * using a publicly reachable HTTPS image URL.
 */
export async function publishFacebookPhotoPost(
  args: PublishFacebookPhotoArgs,
): Promise<FacebookPublishResult> {
  const rawUrl = args.imageUrl.trim();
  if (!rawUrl) {
    throw new FacebookPostError("'image_url' is required.", 400);
  }

  const validatedUrl = validateHttpUrl(rawUrl, 'image_url', true);
  if (!(await isDeliverableUrl(validatedUrl))) {
    throw new FacebookPostError(
      "'image_url' must be a publicly reachable HTTPS URL.",
      400,
    );
  }

  const payload: Record<string, string> = { url: validatedUrl };
  if (args.caption && args.caption.trim()) {
    payload.caption = args.caption.trim();
  }

  return postToFacebookEdge('photos', payload);
}
