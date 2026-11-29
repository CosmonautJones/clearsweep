import { DbError, PayError, logPayments } from "@/lib/payments/errors";
import { fail, notConfigured, paymentsDeps } from "@/lib/payments/handler";
import type { ApiEvent } from "@/lib/payments/stripe";
import { handleStripeEvent } from "@/lib/payments/webhook";
import { serverEnv } from "@/lib/server/env";
import { json, readBody } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_EVENT_BYTES = 1024 * 1024;
const bad = () => fail(new PayError(400, "invalid_request", "Invalid webhook"));

/**
 * POST /api/stripe/webhook — called by Stripe only.
 *
 * 1. The signature is checked over the exact bytes received (never re-serialised JSON) with
 *    STRIPE_WEBHOOK_SECRET. Missing or wrong → 400, and nothing has been touched.
 * 2. The event id is recorded BEFORE anything is done. Already there → 200: Stripe delivers at
 *    least once, and a repeat must not act twice.
 * 3. The event is handled. Done or deliberately ignored → 200.
 * 4. If handling fails after the id was recorded, the record is removed again and the answer is
 *    500. Without that removal Stripe's retry would look like a duplicate and be dropped — and a
 *    paid checkout whose browser never came back would stay unbooked. If even the removal fails,
 *    that is logged; the handlers are idempotent, so the repair for that rare case is re-sending
 *    the event from the Stripe dashboard after deleting its row.
 *
 * Failing before step 2 (database unreachable) also answers 500 with nothing recorded, so the
 * retry is processed normally.
 */
export async function POST(request: Request) {
  const secret = serverEnv("STRIPE_WEBHOOK_SECRET");
  const deps = paymentsDeps();
  if (!secret || !deps) return notConfigured();

  const signature = request.headers.get("stripe-signature");
  const raw = await readBody(request, MAX_EVENT_BYTES);
  if (!signature || !raw) return bad();
  let event: ApiEvent;
  try {
    event = deps.stripe.webhooks.constructEvent(raw, signature, secret);
  } catch {
    return bad();
  }
  if (typeof event?.id !== "string" || typeof event.type !== "string" || event.id.length > 255 || event.type.length > 100) return bad();

  let fresh: boolean;
  try {
    fresh = await deps.db.recordStripeEvent(event.id, event.type);
  } catch (e) {
    logPayments("webhook: event not recorded", e instanceof DbError ? e.code : undefined);
    return fail(new PayError(500, "server_error", "Try again"));
  }
  if (!fresh) return json({ received: true, duplicate: true });

  try {
    return json({ received: true, result: await handleStripeEvent(deps, event) });
  } catch (e) {
    logPayments(`webhook: ${event.type} failed`, e instanceof DbError ? e.code : undefined);
    try {
      await deps.db.forgetStripeEvent(event.id);
    } catch {
      logPayments("webhook: failed event could not be released for retry");
    }
    return fail(new PayError(500, "server_error", "Try again"));
  }
}
