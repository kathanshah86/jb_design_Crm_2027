import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabasePublicEnv, isPreviewMode } from './env'
import { createPreviewSupabaseClient } from './preview-client'

const PROXY_PREFIX = '/api/sb'

/**
 * Rewrite browser Supabase HTTP calls to same-origin `/api/sb/...` (proxied by
 * `next.config.ts` `rewrites()`). Keeps the real Supabase URL in
 * `createBrowserClient` so auth cookie names (`sb-<ref>-auth-token`) stay
 * identical to SSR/middleware while preventing direct `*.supabase.co` ISP/DNS
 * blocks from triggering `TypeError: Failed to fetch`.
 */
export function rewriteSupabaseRequestInput(
  input: RequestInfo | URL,
  supabaseOrigin: string,
): RequestInfo | URL {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url

  if (!rawUrl.startsWith(supabaseOrigin)) return input

  const suffix = rawUrl.slice(supabaseOrigin.length)
  const rewrittenUrl = `${PROXY_PREFIX}${suffix.startsWith('/') ? suffix : `/${suffix}`}`

  if (typeof input === 'string' || input instanceof URL) {
    return rewrittenUrl
  }
  return new Request(rewrittenUrl, input)
}

export function createProxiedSupabaseFetch(
  supabaseUrl: string,
  baseFetch: typeof fetch = (...args) => fetch(...args),
): typeof fetch {
  let supabaseOrigin = ''
  try {
    supabaseOrigin = new URL(supabaseUrl).origin
  } catch {
    return baseFetch
  }

  return (input: RequestInfo | URL, init?: RequestInit) => {
    const target = rewriteSupabaseRequestInput(input, supabaseOrigin)
    return baseFetch(target, init)
  }
}

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined

export function createClient() {
  if (browserClient) return browserClient

  if (isPreviewMode()) {
    browserClient = createPreviewSupabaseClient()
    return browserClient
  }

  const { url, anonKey } = getSupabasePublicEnv()
  browserClient = createBrowserClient(
    url,
    anonKey,
    typeof window !== 'undefined'
      ? { global: { fetch: createProxiedSupabaseFetch(url) } }
      : undefined,
  )

  return browserClient
}
