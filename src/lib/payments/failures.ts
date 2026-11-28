// Turns a payment route's answer into something a screen can act on. Pure.
import type { PaymentsError } from "./contract";

export type FailureCode =
  | "quote_changed" // CS001
  | "earlier_booking" // CS004
  | "out_of_area" // CS005
  | "session_ended" // CS006: this request id is spent, mint a new one
  | "location" // the signed address token is missing, expired or invalid
  | "not_paid" // Stripe has no successful payment for this request (or no such checkout)
  | "card" // the card was refused: `message` is Stripe's own sentence
  | "auth"
  | "not_configured" // 503: the server has no Stripe keys yet
  | "temporary" // Stripe or the database couldn't be reached; the same call is safe to repeat
  | "network" // no answer at all
  | "unknown";

export interface Failure {
  kind: "error";
  code: FailureCode;
  message: string;
  /** quote_changed: whether money had moved (and was refunded in full). */
  refunded?: boolean;
  /** earlier_booking: the job the customer already has. */
  jobId?: string;
  /** The request id is finished (any 409 except "not paid yet"): the next attempt needs a new one. */
  spent?: boolean;
}

export const MESSAGES = {
  network: "We couldn't reach the server. Check your connection and try again.",
  temporary: "The payment service didn't answer. Nothing was charged twice — try again in a moment.",
  auth: "Your session expired. Sign in again to finish booking.",
  notConfigured: "Online booking is being set up. Please try again soon.",
  unknown: "Something went wrong — try again",
  quoteNotCharged: "The price changed before we took payment, so your card was not charged.",
  quoteRefunded: "The price changed while you were paying, so we refunded your card in full.",
  outOfArea: "We don't serve this address yet.",
  location: "Choose your address from the suggestions again",
  notPaid: "That payment didn't go through. Your card was not charged.",
  card: "Your card was declined. Try again or use another card.",
  sessionEnded: "That checkout was closed before any payment was taken. Your card was not charged — pay again to book.",
  sessionEndedRefunded: "That checkout was closed and your payment is being refunded in full. Pay again to book.",
} as const;

const text = (v: unknown) => (typeof v === "string" && v.trim() && v.length <= 300 ? v.trim() : null);
const f = (code: FailureCode, message: string, extra: Partial<Failure> = {}): Failure => ({ kind: "error", code, message, ...extra });

export type Stage = "start" | "complete" | "card" | "retry";

/**
 * `status` 0 means the request got no answer. `stage` matters for CS001 without an explicit
 * `refunded`: at `start` nothing has been charged; at `complete` the deposit was taken and refunded.
 */
export function mapFailure(status: number, body: Partial<PaymentsError> | null | undefined, stage: Stage): Failure {
  const failure = classify(status, body, stage);
  // The server closes a checkout on every 409 except "not paid yet"; reusing its id would answer CS006.
  const spent = status === 409 && (stage === "start" || stage === "complete") && failure.code !== "not_paid";
  return spent ? { ...failure, spent } : failure;
}

function classify(status: number, body: Partial<PaymentsError> | null | undefined, stage: Stage): Failure {
  if (status === 0) return f("network", MESSAGES.network);
  const b = (body ?? {}) as Partial<PaymentsError> & { message?: unknown; job_id?: unknown };
  const code: string = typeof b.code === "string" ? b.code : "";
  const said = text(b.error) ?? text(b.message);

  switch (code) {
    case "CS001": {
      const refunded = typeof b.refunded === "boolean" ? b.refunded : stage === "complete";
      return f("quote_changed", refunded ? MESSAGES.quoteRefunded : MESSAGES.quoteNotCharged, { refunded });
    }
    case "CS004": {
      const jobId = text(b.details) ?? text(b.job_id);
      return jobId ? f("earlier_booking", "Your earlier booking is confirmed", { jobId }) : f("unknown", said ?? MESSAGES.unknown);
    }
    case "CS005":
      return f("out_of_area", MESSAGES.outOfArea);
    case "CS006":
      // Not charged, or a refund is on its way: whichever the server says.
      return b.refunded === true ? f("session_ended", MESSAGES.sessionEndedRefunded, { refunded: true }) : f("session_ended", MESSAGES.sessionEnded, { refunded: false });
    case "location_invalid":
      return f("location", MESSAGES.location);
    case "payment_incomplete":
      return f("not_paid", MESSAGES.notPaid);
    case "not_found":
      return stage === "complete" ? f("not_paid", MESSAGES.notPaid) : f("unknown", said ?? MESSAGES.unknown);
    case "card_error":
      return f("card", said ?? MESSAGES.card);
    case "unauthorized":
      return f("auth", MESSAGES.auth);
    case "not_configured":
      return f("not_configured", MESSAGES.notConfigured);
    case "unavailable":
      return f("temporary", MESSAGES.temporary);
    case "server_error":
      return f("unknown", MESSAGES.unknown);
  }
  // No (or an unknown) code: go by the status.
  if (status === 401 || status === 403) return f("auth", MESSAGES.auth);
  if (status === 402) return f("card", said ?? MESSAGES.card);
  if (status === 502 || status === 503 || status === 504) return f("temporary", MESSAGES.temporary);
  if (stage === "complete" && status === 404) return f("not_paid", MESSAGES.notPaid);
  // The routes' own 4xx sentences (`rejected`, `invalid_request`, …) are written for people.
  if (status >= 400 && status < 500 && said) return f("unknown", said);
  return f("unknown", MESSAGES.unknown);
}
