import { parseStart, startCheckout } from "@/lib/payments/checkout";
import { customerRoute } from "@/lib/payments/handler";
import { serverEnv } from "@/lib/server/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/checkout/start — signed-in customer. Body: `CheckoutStartRequest`.
 * → `{client_secret, intent_type, deposit, deposit_cents, quote}` to pay, or `{job_id}` if already booked.
 * The amount is the database's deposit for the booking; the address is the signed location token's.
 */
export function POST(request: Request) {
  return customerRoute(
    request,
    "start",
    ({ deps, userId, body }) => startCheckout(deps, userId, parseStart(body), serverEnv("GEOCODE_SIGNING_SECRET") ?? ""),
    ["GEOCODE_SIGNING_SECRET"],
  );
}
