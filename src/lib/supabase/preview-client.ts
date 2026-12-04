import type { SupabaseClient } from '@supabase/supabase-js'

interface QueryResult {
  data: unknown
  error: null
  count?: number | null
}

/**
 * Chainable no-op query builder returned by `createPreviewSupabaseClient()`
 * when `isPreviewMode()` is active, preventing network calls to placeholder
 * Supabase URLs while Supabase credentials are still empty.
 */
function createPreviewQueryBuilder(
  defaultResult: QueryResult = { data: [], error: null, count: 0 }
) {
  let result: QueryResult = { ...defaultResult }

  const builder: Record<string, unknown> = {
    select(_columns?: string, options?: { count?: string; head?: boolean }) {
      if (options?.head) {
        result = { data: null, error: null, count: 0 }
      }
      return proxy
    },
    single() {
      result = { data: null, error: null }
      return proxy
    },
    maybeSingle() {
      result = { data: null, error: null }
      return proxy
    },
    then(
      onfulfilled?: (value: QueryResult) => unknown,
      onrejected?: (reason: unknown) => unknown
    ) {
      return Promise.resolve(result).then(onfulfilled, onrejected)
    },
  }

  const proxy: unknown = new Proxy(builder, {
    get(target, prop) {
      if (prop in target) {
        return target[prop as string]
      }
      // Return self for all filter/modifier/mutation methods (eq, order, limit, etc.)
      return () => proxy
    },
  })

  return proxy
}

/**
 * Minimal Supabase client stub for dev preview mode (`NEXT_PUBLIC_PREVIEW_MODE=true`
 * with empty Supabase env vars).
 */
export function createPreviewSupabaseClient(): SupabaseClient {
  const channelStub = {
    on() {
      return channelStub
    },
    subscribe() {
      return channelStub
    },
    unsubscribe: async () => 'ok',
  }

  return {
    from: () => createPreviewQueryBuilder({ data: [], error: null, count: 0 }),
    rpc: () => createPreviewQueryBuilder({ data: null, error: null }),
    channel: () => channelStub,
    removeChannel: async () => 'ok',
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      getUser: async () => ({ data: { user: null }, error: null }),
      signOut: async () => ({ error: null }),
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => {} } },
      }),
    },
    storage: {
      from: () => ({
        upload: async () => ({ data: null, error: null }),
        getPublicUrl: () => ({ data: { publicUrl: '' } }),
        createSignedUrl: async () => ({ data: null, error: null }),
        remove: async () => ({ data: [], error: null }),
      }),
    },
  } as unknown as SupabaseClient
}
