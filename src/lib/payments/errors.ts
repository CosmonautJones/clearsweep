import type { PaymentsError, PaymentsErrorCode } from "./contract";
import { classifyStripeError } from "./stripe";

/** An answer for the caller: HTTP status plus a body that is safe to show. Nothing else is ever sent. */
export class PayError extends Error {
  constructor(
    public status: number,
    public code: PaymentsErrorCode,
    message: string,
    public extra: Pick<PaymentsError, "details" | "refunded" | "reason"> = {},
  ) {
    super(message);
    this.name = "PayError";
  }
  body(): PaymentsError {
    return { error: this.message, code: this.code, ...this.extra };
  }
}

/** A database call failed. `code` is the SQLSTATE / PostgREST code; `userMessage` only for errors the database wrote for users. */
export class DbError extends Error {
  constructor(
    public fn: string,
    public code: string,
    public userMessage: string | null,
    public details: string | null = null,
  ) {
    super(`payments db ${fn} failed (${code})`);
    this.name = "DbError";
  }
}

/** Logs carry a step and a code at most — never keys, messages from providers, addresses, emails or card details. */
export function logPayments(step: string, code?: string) {
  console.error(`payments: ${step}${code ? ` (${code.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 60)})` : ""}`);
}

const QUOTE_CHANGED = "Your quote changed. Review the updated estimate before confirming.";

/** Turns anything thrown inside a payment route into the PayError to answer with. */
export function toPayError(e: unknown, step: string): PayError {
  if (e instanceof PayError) return e;
  if (e instanceof DbError) {
    const msg = e.userMessage;
    if (msg && /^(checkout not found|not your job)$/i.test(msg)) return new PayError(404, "not_found", "We couldn't find that.");
    if (e.code === "CS001") return new PayError(409, "CS001", msg ?? QUOTE_CHANGED);
    if (e.code === "CS004") return new PayError(409, "CS004", msg ?? "You already booked this time.", e.details ? { details: e.details } : {});
    if (e.code === "CS005") return new PayError(409, "CS005", msg ?? "Outside our service area");
    if (e.code === "CS006") return new PayError(409, "CS006", msg ?? "This checkout has ended. Start again.");
    if (e.code === "CS007") return new PayError(409, "unavailable", "Something changed while we set up your payment. Try again.");
    if (msg) return new PayError(409, "rejected", msg);
    logPayments(`${step}: database ${e.fn} failed`, e.code);
    return new PayError(502, "unavailable", "We couldn't reach the booking system. Try again.");
  }
  const failure = classifyStripeError(e);
  const fromStripe = typeof e === "object" && e !== null && typeof (e as { type?: unknown }).type === "string";
  if (fromStripe && failure.kind === "card") return new PayError(402, "card_error", failure.message);
  if (fromStripe) {
    logPayments(`${step}: stripe request failed`, failure.code);
    if (failure.kind === "invalid" && failure.code === "amount_too_small")
      return new PayError(409, "rejected", "This amount is too small to pay by card.");
    return new PayError(502, "unavailable", "We couldn't reach the payment provider. Try again.");
  }
  logPayments(`${step}: unexpected failure`);
  return new PayError(500, "server_error", "Something went wrong. Try again.");
}
