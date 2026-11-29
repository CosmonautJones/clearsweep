// What the "Update card" sheet may claim after Stripe confirmed a SetupIntent. Pure.
import type { Failure } from "./failures";

export type SaveCardAnswer = { kind: "saved"; card: { brand: string; last4: string } | null } | { kind: "processing" } | Failure | null;

export type CardOutcome =
  /** The server has the card: it is the card on file. */
  | { state: "saved"; card: { brand: string; last4: string } | null }
  /** Stripe accepted it but our server hasn't stored it yet (still settling, or we couldn't ask). */
  | { state: "confirming" }
  /** The server says the setup did not complete: nothing was saved. */
  | { state: "failed"; message: string };

export const CARD_NOT_SAVED = "That card wasn't saved. Check the details and try again.";

export function cardOutcome(answer: SaveCardAnswer): CardOutcome {
  if (!answer) return { state: "confirming" };
  if (answer.kind === "saved") return { state: "saved", card: answer.card };
  if (answer.kind === "processing") return { state: "confirming" };
  // No answer at all is not a refusal: the webhook stores the card too.
  if (answer.code === "network" || answer.code === "temporary") return { state: "confirming" };
  return { state: "failed", message: answer.code === "not_paid" ? CARD_NOT_SAVED : answer.message };
}

/** A failed charge is retried only on a card the server has actually stored (otherwise the old card would be charged again). */
export const mayRetry = (o: CardOutcome) => o.state === "saved";

/** Back from a redirect-based card setup: Stripe appends these to the return URL. */
export function setupReturn(search: string): { intentId: string; failed: boolean } | null {
  const p = new URLSearchParams(search);
  const intentId = p.get("setup_intent");
  if (!intentId || !/^seti_[A-Za-z0-9_]+$/.test(intentId)) return null;
  return { intentId, failed: p.get("redirect_status") === "failed" };
}
