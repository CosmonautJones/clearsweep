import { RateLimiter } from "@/lib/geocode/rateLimit";
import { bearerToken, userIdFor } from "@/lib/server/auth";
import { serverEnv } from "@/lib/server/env";
import { json, readJsonObject } from "@/lib/server/http";
import type { PaymentsError } from "./contract";
import { createPaymentsDb } from "./db";
import { PayError, toPayError } from "./errors";
import { createStripe } from "./stripe";
import type { Deps } from "./tasks";

type Env = Record<string, string | undefined>;

/** Stripe + service-role database, or null when a key is missing (the route then answers 503). */
export function paymentsDeps(env: Env = process.env): Deps | null {
  const stripeKey = serverEnv("STRIPE_SECRET_KEY", env);
  const serviceKey = serverEnv("SUPABASE_SERVICE_ROLE_KEY", env);
  const url = serverEnv("NEXT_PUBLIC_SUPABASE_URL", env);
  if (!stripeKey || !serviceKey || !url) return null;
  // Only a configured https origin is ever used in a Stripe return_url — never anything from a request.
  const appUrl = serverEnv("APP_URL", env)?.replace(/\/+$/, "") ?? null;
  return { stripe: createStripe(stripeKey), db: createPaymentsDb(url, serviceKey), appUrl: appUrl && /^https:\/\/[^\s/?#]+$/.test(appUrl) ? appUrl : null };
}

export const fail = (e: PayError) => json(e.body() satisfies PaymentsError, e.status);
export const notConfigured = () => fail(new PayError(503, "not_configured", "Online payments are being set up. Try again later."));

// Each call costs a database transaction and usually a Stripe request: plenty for a person, useless for a loop.
const limiter = new RateLimiter(40, 60_000);

const BODY_ERRORS = {
  400: "Send a JSON object.",
  413: "That request is too large.",
  415: "Send JSON.",
} as const;

/**
 * The frame every customer-facing payment route shares, in this order: configuration (503), session
 * (401), rate limit (429), body (JSON object ≤ 200 KB), then `work`. Whatever `work` throws leaves as a safe
 * `PaymentsError`; the raw error never does.
 */
export async function customerRoute(
  request: Request,
  step: string,
  work: (ctx: { deps: Deps; userId: string; body: Record<string, unknown> }) => Promise<{ status: number; body: unknown }>,
  extraEnv: string[] = [],
) {
  const deps = paymentsDeps();
  if (!deps || extraEnv.some((name) => !serverEnv(name))) return notConfigured();

  const token = bearerToken(request);
  const signIn = () => fail(new PayError(401, "unauthorized", "Sign in to continue."));
  if (!token) return signIn();
  let userId: string | null | "unconfigured";
  try {
    userId = await userIdFor(token);
  } catch {
    return fail(new PayError(503, "unavailable", "We couldn't check your session. Try again."));
  }
  if (userId === "unconfigured") return notConfigured();
  if (!userId) return signIn();

  const wait = limiter.check(userId);
  if (wait > 0) return json({ error: "Too many attempts. Try again in a minute.", code: "unavailable" } satisfies PaymentsError, 429, { "Retry-After": String(wait) });

  const parsed = await readJsonObject(request);
  if (!parsed.ok) return fail(new PayError(parsed.status, "invalid_request", BODY_ERRORS[parsed.status]));

  try {
    const done = await work({ deps, userId, body: parsed.value });
    return json(done.body, done.status);
  } catch (e) {
    return fail(toPayError(e, step));
  }
}
