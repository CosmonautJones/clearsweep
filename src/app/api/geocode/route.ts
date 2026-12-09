import { NextResponse } from "next/server";
import { demoGeocode } from "@/lib/geo";
import { geoapifyUrl, parseGeoapify } from "@/lib/geocode/geoapify";
import { RateLimiter } from "@/lib/geocode/rateLimit";
import { cleanQuery, type GeocodeResult } from "@/lib/geocode/types";
import { signLocation } from "@/lib/geocode/token";
import { IS_LIVE } from "@/lib/mode";
import { bearerToken, userIdFor } from "@/lib/server/auth";
import { serverEnv } from "@/lib/server/env";
import { databaseTakeHit, sharedLimit } from "@/lib/server/sharedLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROVIDER_TIMEOUT_MS = 8000;
const limiter = new RateLimiter(20, 60_000);
// Daily caps protect the provider quota: live bookings need a picked suggestion, so an exhausted
// quota would stop all bookings. 1.9.0: counted in the database, shared by every server instance;
// the in-memory limiters below only decide when the database can't be asked.
const DAY_S = 24 * 60 * 60;
const PER_USER_DAY = 200;
const ALL_DAY = Math.max(1, Number(process.env.GEOCODE_DAILY_CAP) || 2500);
const dailyPerUser = new RateLimiter(PER_USER_DAY, DAY_S * 1000);
const dailyAll = new RateLimiter(ALL_DAY, DAY_S * 1000, 4);

function json(body: { results: GeocodeResult[] } | { error: string }, status = 200, headers?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store", ...headers } });
}

/** Adds the signed location token the checkout needs. Without the signing secret results stay plain. */
function signed(results: GeocodeResult[]): GeocodeResult[] {
  const secret = serverEnv("GEOCODE_SIGNING_SECRET");
  return secret ? results.map((r) => ({ ...r, token: signLocation(r, secret) })) : results;
}

/**
 * GET /api/geocode?q=<text> → {results: [{label, lat, lng, token?}]} (max 5). Signed-in users only.
 * `token` (present when GEOCODE_SIGNING_SECRET is set) is what /api/checkout/start accepts as the
 * booking location; the demo fallback is never signed.
 */
export async function GET(request: Request) {
  const token = bearerToken(request);
  if (!token) return json({ error: "Sign in to look up addresses" }, 401);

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
  if ((await sharedLimit(databaseTakeHit(), `geocode:user:${uid}`, PER_USER_DAY, DAY_S, dailyPerUser)) > 0) return json({ error: "Too many address lookups today. Try again tomorrow." }, 429);

  const q = cleanQuery(new URL(request.url).searchParams.get("q"));
  if (!q) return json({ error: "Enter 3 to 200 characters" }, 400);

  const apiKey = serverEnv("GEOAPIFY_API_KEY");
  if (!apiKey) {
    if (IS_LIVE) return json({ error: "Address lookup is not configured" }, 503);
    const [lat, lng] = demoGeocode(q);
    return json({ results: [{ label: q, lat, lng }] });
  }

  if ((await sharedLimit(databaseTakeHit(), "geocode:all", ALL_DAY, DAY_S, dailyAll)) > 0) {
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
    return json({ results: signed(parseGeoapify(await res.json())) });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    console.error(`geocode: provider ${timedOut ? "timed out" : "request failed"}`);
    return json({ error: timedOut ? "Address lookup timed out. Try again." : "Address lookup failed. Try again." }, timedOut ? 504 : 502);
  }
}
