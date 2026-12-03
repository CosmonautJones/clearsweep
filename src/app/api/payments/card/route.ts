import { beginCardSetup, confirmCardSetup, removeCard } from "@/lib/payments/cards";
import { PayError } from "@/lib/payments/errors";
import { customerRoute } from "@/lib/payments/handler";
import { isStripeId } from "@/lib/payments/stripe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/payments/card — signed-in customer, "Update card".
 * `{consent?}` → `{client_secret, intent_type: "setup"}`; after the browser confirms it,
 * `{setup_intent}` → `{card: {brand, last4}}`. Card numbers only ever go from the browser to Stripe.
 * `{remove: true}` → `{removed: true}`: "Remove card". Whose card is decided by the session alone.
 */
export function POST(request: Request) {
  return customerRoute(request, "card", async ({ deps, userId, body }) => {
    if (body.remove !== undefined) {
      // Exactly `{remove: true}`: a removal is never a side effect of a malformed save request.
      if (body.remove !== true || Object.keys(body).length !== 1) throw new PayError(400, "invalid_request", "Check the request and try again.");
      return { status: 200, body: await removeCard(deps, userId) };
    }
    if (body.setup_intent === undefined) return { status: 200, body: await beginCardSetup(deps, userId, body.consent === true) };
    if (!isStripeId(body.setup_intent, "seti_")) throw new PayError(400, "invalid_request", "Check the request and try again.");
    return confirmCardSetup(deps, userId, body.setup_intent);
  });
}
