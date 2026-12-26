import { FacebookPostError, MAX_PHOTOS_PER_POST } from '@/lib/social/facebook';

/**
 * Normalize single (`image_url`) or multiple (`image_urls`) photo inputs from
 * API request bodies while preserving order and enforcing Meta's 10-photo cap.
 */
export function parseRequestImageUrls(
  imageUrlsRaw: unknown,
  imageUrlRaw: unknown,
): string[] {
  if (imageUrlsRaw !== undefined) {
    if (!Array.isArray(imageUrlsRaw)) {
      throw new FacebookPostError("'image_urls' must be an array of URLs.", 400);
    }
    const urls: string[] = [];
    for (const item of imageUrlsRaw) {
      if (typeof item !== 'string') {
        throw new FacebookPostError(
          "Every item in 'image_urls' must be a URL string.",
          400,
        );
      }
      const trimmed = item.trim();
      if (trimmed) urls.push(trimmed);
    }
    if (urls.length > MAX_PHOTOS_PER_POST) {
      throw new FacebookPostError(
        `Meta allows at most ${MAX_PHOTOS_PER_POST} photos per post.`,
        400,
      );
    }
    if (urls.length > 0) return urls;
  }

  if (typeof imageUrlRaw === 'string' && imageUrlRaw.trim()) {
    return [imageUrlRaw.trim()];
  }
  return [];
}

/**
 * Extract stored photo URLs from a `social_posts` row, supporting both the
 * `image_urls` array column and legacy/fallback single-or-JSON `image_url`.
 */
export function extractStoredImageUrls(row: {
  image_urls?: unknown;
  image_url?: unknown;
}): string[] {
  if (Array.isArray(row.image_urls)) {
    const arr = row.image_urls
      .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      .map((u) => u.trim());
    if (arr.length > 0) return arr;
  }

  if (typeof row.image_url === 'string' && row.image_url.trim()) {
    const raw = row.image_url.trim();
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          return parsed
            .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
            .map((u) => u.trim());
        }
      } catch {
        // Fall through and treat as regular URL string
      }
    }
    return [raw];
  }

  return [];
}
