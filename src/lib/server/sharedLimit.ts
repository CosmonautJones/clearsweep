import { createClient } from "@supabase/supabase-js";
import type { RateLimiter } from "@/lib/geocode/rateLimit";
import { serverEnv } from "./env";

/** Calls the database's `take_rate_hit`: 0 when allowed, otherwise seconds to wait. */
export type TakeHit = (key: string, limit: number, windowSeconds: number) => Promise<number>;

/**
 * 1.9.0: a limit counted in the database, so every server instance shares it and a cold start
 * doesn't reset it. If the database can't be asked (no service key, or an error), the in-memory
 * limiter for that same limit decides instead, as before 1.9.0, so lookups never stop on our side.
 */
export async function sharedLimit(
  take: TakeHit | null,
  key: string,
  limit: number,
  windowSeconds: number,
  fallback: RateLimiter,
): Promise<number> {
  if (take) {
    try {
      const wait = await take(key, limit, windowSeconds);
      if (Number.isFinite(wait) && wait >= 0) return wait;
    } catch {
      // fall through to the in-memory count
    }
  }
  return fallback.check(key);
}

let cached: TakeHit | null | undefined;

/** The database-backed counter, or null when the service key isn't set (the demo, tests). */
export function databaseTakeHit(): TakeHit | null {
  if (cached !== undefined) return cached;
  const url = serverEnv("NEXT_PUBLIC_SUPABASE_URL");
  const serviceKey = serverEnv("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return (cached = null);
  const sb = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  cached = async (key, limit, windowSeconds) => {
    const { data, error } = await sb.rpc("take_rate_hit", { p_key: key, p_limit: limit, p_window_seconds: windowSeconds });
    if (error) throw error;
    return Number(data);
  };
  return cached;
}
