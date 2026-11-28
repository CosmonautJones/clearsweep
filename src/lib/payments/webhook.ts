import { applyCardSetup } from "./cards";
import { completeCheckout, isUuid } from "./checkout";
import { DbError, PayError } from "./errors";
import { isStripeId, retrieveIntent, type ApiEvent } from "./stripe";
import type { Deps } from "./tasks";

export const HANDLED_EVENTS = ["payment_intent.succeeded", "payment_intent.payment_failed", "setup_intent.succeeded", "charge.refunded"] as const;

export type Handled = "booked" | "pending" | "not_booked" | "payment_recorded" | "failure_recorded" | "card_saved" | "ignored";

const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Acts on one verified, not-yet-seen Stripe event. Every branch is idempotent (Stripe may deliver
 * an event again after a failure, and the browser may be doing the same work at the same moment),
 * and takes only the object's id from the event: the state is read again from Stripe or decided by
 * the database, so an old or out-of-order event cannot undo a newer truth.
 * Returns what was done; throws only when the work should be retried.
 */
export async function handleStripeEvent(deps: Deps, event: ApiEvent): Promise<Handled> {
  const object = isRow(event.data?.object) ? event.data.object : {};
  const metadata = isRow(object.metadata) ? object.metadata : {};

  if (event.type === "payment_intent.succeeded" || event.type === "setup_intent.succeeded") {
    const setup = event.type === "setup_intent.succeeded";
    if (!isStripeId(object.id, setup ? "seti_" : "pi_")) return "ignored";
    const owner = await deps.db.paymentByIntent(object.id);
    if (owner?.type === "checkout") {
      // The customer paid but the browser never came back (closed tab, lost signal): book it now.
      try {
        return (await completeCheckout(deps, owner.requestId, object.id)).status === 200 ? "booked" : "pending";
      } catch (e) {
        // A final answer (quote changed and refund queued, intent not really paid, checkout unknown
        // to the database): retrying the event would only get the same answer again.
        if ((e instanceof PayError && e.status < 500) || (e instanceof DbError && e.userMessage)) return "not_booked";
        throw e;
      }
    }
    if (setup) {
      if (metadata.purpose !== "card_update" || !isUuid(metadata.user)) return "ignored";
      try {
        return (await applyCardSetup(deps, metadata.user, await retrieveIntent(deps.stripe, object.id))) ? "card_saved" : "pending";
      } catch (e) {
        if (e instanceof PayError && e.status < 500) return "ignored";
        throw e;
      }
    }
    if (owner?.type === "payment") {
      if (owner.status !== "succeeded") await deps.db.markIntentResult(object.id, true, null);
      return "payment_recorded";
    }
    if (isUuid(metadata.task_id)) {
      // The runner charged the card and died before telling the database: the task id on the intent says whose it is.
      await deps.db.completeTask(metadata.task_id, true, object.id, null, false);
      return "payment_recorded";
    }
    return "ignored";
  }

  if (event.type === "payment_intent.payment_failed") {
    if (!isStripeId(object.id, "pi_")) return "ignored";
    const owner = await deps.db.paymentByIntent(object.id);
    // A failed checkout attempt needs nothing (the customer is looking at the reason). A failed
    // balance is normally recorded by the runner itself; only a payment still waiting is updated.
    if (owner?.type !== "payment" || owner.status !== "pending") return "ignored";
    const error = isRow(object.last_payment_error) ? object.last_payment_error : {};
    const message = typeof error.message === "string" && error.message.trim() ? error.message.trim().slice(0, 300) : "Your card was declined.";
    await deps.db.markIntentResult(object.id, false, message);
    return "failure_recorded";
  }

  // charge.refunded: refunds the app asks for are recorded by the task runner when Stripe accepts
  // them, so there is nothing to add. Anything else Stripe sends is acknowledged and dropped.
  return "ignored";
}
