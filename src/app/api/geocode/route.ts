import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { demoGeocode } from "@/lib/geo";
import { geoapifyUrl, parseGeoapify } from "@/lib/geocode/geoapify";
import { RateLimiter } from "@/lib/geocode/rateLimit";
import { cleanQuery, type GeocodeResult } from "@/lib/geocode/types";
import { IS_LIVE } from "@/lib/mode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROVIDER_TIMEOUT_MS = 8000;
const limiter = new RateLimiter(20, 60_000);
// Daily caps protect the provider quota: live bookings need a picked suggestion, so an exhausted
// quota would stop all bookings. Counters are per server instance; a shared store comes in phase 2.
const DAY_MS = 24 * 60 * 60 * 1000;
const dailyPerUser = new RateLimiter(200, DAY_MS);
const dailyAll = new RateLimiter(Math.max(1, Number(process.env.GEOCODE_DAILY_CAP) || 2500), DAY_MS, 4);

// Verified tokens are remembered briefly so each keystroke doesn't cost a round trip to Supabase Auth.
const TOKEN_TTL_MS = 60_000;
const verified = new Map<string, { uid: string; until: number }>();

function json(body: { results: GeocodeResult[] } | { error: string }, status = 200, headers?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store", ...headers } });
}

async function userIdFor(token: string): Promise<string | null | "unconfigured"> {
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

/** GET /api/geocode?q=<text> → {results: [{label, lat, lng}]} (max 5). Signed-in users only. */
export async function GET(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
  if (!token || token.length > 8192) return json({ error: "Sign in to look up addresses" }, 401);

  let uid: string | null | "unconfigured";
  try {
    uid = await userIdFor(token);
  } catch {
    return json({ error: "Address lookup is unavailable" }, 503);
  }
  if (uid === "unconfigured") return json({ error: "Address lookup is not configured" }, 503);
  if (!uid) return json({ error: "Sign in to look up addresses" }, 401);

  const wait = limiter.check(uid);
  if (wait > 0) return json({ error: "Too many address lookups. Try again in a minute." }, 429, { "Retry-After": String(wait) });
  if (dailyPerUser.check(uid) > 0) return json({ error: "Too many address lookups today. Try again tomorrow." }, 429);

  const q = cleanQuery(new URL(request.url).searchParams.get("q"));
  if (!q) return json({ error: "Enter 3 to 200 characters" }, 400);

  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) {
    if (IS_LIVE) return json({ error: "Address lookup is not configured" }, 503);
    const [lat, lng] = demoGeocode(q);
    return json({ results: [{ label: q, lat, lng }] });
  }

  if (dailyAll.check("all") > 0) {
    console.error("geocode: daily cap reached");
    return json({ error: "Address lookup is busy. Try again later." }, 503);
  }

  // Neither the key nor the customer's address is ever logged; provider bodies are never forwarded.
  try {
    const res = await fetch(geoapifyUrl(q, apiKey), {
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      console.error(`geocode: provider responded ${res.status}`);
      return json({ error: "Address lookup failed. Try again." }, 502);
    }
    return json({ results: parseGeoapify(await res.json()) });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    console.error(`geocode: provider ${timedOut ? "timed out" : "request failed"}`);
    return json({ error: timedOut ? "Address lookup timed out. Try again." : "Address lookup failed. Try again." }, timedOut ? 504 : 502);
  }
}
