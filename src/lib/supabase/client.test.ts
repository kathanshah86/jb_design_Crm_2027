import { describe, expect, it, vi } from "vitest";
import {
  createProxiedSupabaseFetch,
  rewriteSupabaseRequestInput,
} from "./client";

describe("same-origin Supabase browser fetch proxy", () => {
  const SUPABASE_URL = "https://gvffftyecepztkadwhnt.supabase.co";

  it("rewrites Supabase HTTP string URLs to /api/sb/... preserving path and query", () => {
    expect(
      rewriteSupabaseRequestInput(
        "https://gvffftyecepztkadwhnt.supabase.co/auth/v1/token?grant_type=password",
        SUPABASE_URL,
      ),
    ).toBe("/api/sb/auth/v1/token?grant_type=password");

    expect(
      rewriteSupabaseRequestInput(
        "https://gvffftyecepztkadwhnt.supabase.co/rest/v1/contacts?select=*",
        SUPABASE_URL,
      ),
    ).toBe("/api/sb/rest/v1/contacts?select=*");
  });

  it("leaves non-Supabase URLs untouched", () => {
    expect(
      rewriteSupabaseRequestInput("https://example.com/api/data", SUPABASE_URL),
    ).toBe("https://example.com/api/data");
  });

  it("proxies Supabase calls through baseFetch with original headers and init", async () => {
    const spy = vi.fn(async () => new Response("{}", { status: 200 }));
    const proxied = createProxiedSupabaseFetch(SUPABASE_URL, spy);

    await proxied(
      "https://gvffftyecepztkadwhnt.supabase.co/auth/v1/token?grant_type=password",
      {
        method: "POST",
        headers: { apikey: "anon-key" },
        body: JSON.stringify({ email: "a@b.com", password: "pw" }),
      },
    );

    expect(spy).toHaveBeenCalledWith(
      "/api/sb/auth/v1/token?grant_type=password",
      expect.objectContaining({
        method: "POST",
        headers: { apikey: "anon-key" },
      }),
    );
  });
});
