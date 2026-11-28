import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

// Verified tokens are remembered briefly so repeated calls don't each cost a round trip to Supabase Auth.
const TOKEN_TTL_MS = 60_000;
const verified = new Map<string, { uid: string; until: number }>();

/** The bearer token of a request, or null when absent or implausibly long. */
export function bearerToken(request: Request): string | null {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  return token && token.length <= 8192 ? token : null;
}

/**
 * The user a Supabase access token belongs to, checked with Supabase Auth (never decoded locally).
 * `null`: not a valid session. `"unconfigured"`: the server has no Supabase settings. Throws when
 * Supabase Auth cannot be reached.
 */
export async function userIdFor(token: string): Promise<string | null | "unconfigured"> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return "unconfigured";
  const key = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  const hit = verified.get(key);
  if (hit && hit.until > now) return hit.uid;
  verified.delete(key);
  const sb = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data.user) return null;
  if (verified.size >= 2000) {
    for (const [k, v] of verified) if (v.until <= now) verified.delete(k);
    if (verified.size >= 2000) verified.clear();
  }
  verified.set(key, { uid: data.user.id, until: now + TOKEN_TTL_MS });
  return data.user.id;
}
