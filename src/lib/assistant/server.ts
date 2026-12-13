import { createClient } from "@supabase/supabase-js";
import { RateLimiter } from "@/lib/geocode/rateLimit";
import { IS_LIVE } from "@/lib/mode";
import { serverEnv } from "@/lib/server/env";
import { json, readJsonObject } from "@/lib/server/http";
import { appOrigin } from "@/lib/server/inviteSend";
import { databaseTakeHit, sharedLimit, type TakeHit } from "@/lib/server/sharedLimit";
import type { DoorDeps, DoorResult, Rpc } from "./door";

/**
 * 1.10.0: what every assistant door route shares: who is calling (by IP, since assistants don't
 * sign in), how often they may call, the CORS headers that let a browser-based assistant call us,
 * and the read-only database access the door runs on (the public anon key; the door's database
 * functions are the only thing it can reach, and they hold no customer data).
 */

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

/** Per caller: a burst limit per minute and a daily cap. Booking links have their own lower cap. */
export const LIMITS = {
  perMinute: 30,
  perDay: 600,
  linksPerDay: 40,
  allPerDay: Math.max(1, Number(process.env.ASSISTANT_DAILY_CAP) || 20000),
} as const;

const DAY_S = 24 * 60 * 60;
const minute = new RateLimiter(LIMITS.perMinute, 60_000);
const daily = new RateLimiter(LIMITS.perDay, DAY_S * 1000);
const dailyLinks = new RateLimiter(LIMITS.linksPerDay, DAY_S * 1000);
const dailyAll = new RateLimiter(LIMITS.allPerDay, DAY_S * 1000, 4);

/**
 * The caller's address. On Vercel `x-real-ip` and the first `x-forwarded-for` entry are set by the
 * platform, not the caller. Anything that doesn't look like an address falls into one shared bucket,
 * so a missing header can't be used to dodge the limit.
 */
export function callerKey(request: Request): string {
  const raw = request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0] ?? "";
  const ip = raw.trim().toLowerCase();
  return /^[0-9a-f:.]{3,45}$/.test(ip) ? ip : "unknown";
}

export interface LimitDeps {
  take: TakeHit | null;
}

/** 0 when the call may go ahead, otherwise seconds to wait. `link` also counts a booking link. */
export async function checkLimits(request: Request, kind: "read" | "link", deps: LimitDeps = { take: databaseTakeHit() }): Promise<number> {
  const ip = callerKey(request);
  const burst = minute.check(ip);
  if (burst > 0) return burst;
  const all = await sharedLimit(deps.take, "assistant:all", LIMITS.allPerDay, DAY_S, dailyAll);
  if (all > 0) return all;
  const day = await sharedLimit(deps.take, `assistant:ip:${ip}`, LIMITS.perDay, DAY_S, daily);
  if (day > 0) return day;
  if (kind === "link") return checkLinkLimit(request, deps);
  return 0;
}

/** Only the daily booking-link cap (the MCP route has already counted the message itself). */
export function checkLinkLimit(request: Request, deps: LimitDeps = { take: databaseTakeHit() }): Promise<number> {
  return sharedLimit(deps.take, `assistant:links:${callerKey(request)}`, LIMITS.linksPerDay, DAY_S, dailyLinks);
}

export function tooMany(wait: number) {
  return json(
    { error: { code: "rate_limited", message: "Too many requests. Wait and try again." } },
    429,
    { ...CORS_HEADERS, "Retry-After": String(Math.max(1, Math.ceil(wait))) },
  );
}

export function answer(result: DoorResult) {
  return json(result.body, result.status, CORS_HEADERS);
}

export function preflight() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

let rpc: Rpc | null | undefined;

/** The database, through the public anon key. Null when the app isn't configured (tests, a bare build). */
function anonRpc(): Rpc | null {
  if (rpc !== undefined) return rpc;
  const url = serverEnv("NEXT_PUBLIC_SUPABASE_URL");
  const anon = serverEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  if (!url || !anon) return (rpc = null);
  const sb = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  rpc = async (fn, args) => {
    const { data, error } = await sb.rpc(fn, args ?? {});
    return { data, error: error ? { code: error.code, message: error.message } : null };
  };
  return rpc;
}

const unconfigured: Rpc = async () => ({ data: null, error: { code: "PGRST202", message: "not configured" } });

export function doorDeps(request: Request): DoorDeps {
  return { rpc: anonRpc() ?? unconfigured, origin: appOrigin(process.env, IS_LIVE, request) };
}

/** The JSON body of a POST, or the error answer to send back. */
export async function jsonBody(request: Request): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const r = await readJsonObject(request);
  if (r.ok) return r;
  const message =
    r.status === 415 ? "Send JSON with Content-Type: application/json." : r.status === 413 ? "The request is too large." : "The body must be a JSON object.";
  return { ok: false, response: json({ error: { code: "invalid_request", message } }, r.status, CORS_HEADERS) };
}
