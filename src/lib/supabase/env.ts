const PLACEHOLDER_SUPABASE_URL = 'https://placeholder.supabase.co'
const PLACEHOLDER_SUPABASE_ANON_KEY = 'placeholder-anon-key'

/**
 * Returns true when both public Supabase env vars are non-empty.
 */
export function isSupabaseConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  )
}

/**
 * Dev-only UI preview mode when Supabase is not configured yet and
 * `NEXT_PUBLIC_PREVIEW_MODE=true` is set in `.env.local`.
 */
export function isPreviewMode(): boolean {
  return (
    process.env.NODE_ENV === 'development' &&
    process.env.NEXT_PUBLIC_PREVIEW_MODE === 'true' &&
    !isSupabaseConfigured()
  )
}

/**
 * Reads public Supabase env vars with safe non-empty fallbacks so the app can
 * boot before Supabase credentials are configured in `.env.local`.
 */
export function getSupabasePublicEnv(): { url: string; anonKey: string } {
  return {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL || PLACEHOLDER_SUPABASE_URL,
    anonKey:
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || PLACEHOLDER_SUPABASE_ANON_KEY,
  }
}
