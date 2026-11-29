import { completeOwnCheckout, isUuid } from "@/lib/payments/checkout";
import { PayError } from "@/lib/payments/errors";
import { customerRoute } from "@/lib/payments/handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/checkout/complete — signed-in customer. Body: `{request_id}`.
 * → 200 `{job_id}` once Stripe confirms the payment, 202 while the bank is still settling.
 * Nothing in the body says the payment succeeded: that is read from Stripe.
 */
export function POST(request: Request) {
  return customerRoute(request, "complete", ({ deps, userId, body }) => {
    if (!isUuid(body.request_id)) throw new PayError(400, "invalid_request", "Check the request and try again.");
    return completeOwnCheckout(deps, userId, body.request_id.toLowerCase());
  });
}
