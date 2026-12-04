/**
 * `skipped`  not attempted (channel off, not configured, nothing to send to)
 * `sent`     delivered to the provider
 * `failed`   attempted, failed in a way worth retrying
 * `expired`  attempted, every push subscription was gone (404/410) — retrying can't help
 * `rejected` attempted, the provider refused the request itself (4xx) — retrying can't help
 */
export type ChannelResult = "skipped" | "sent" | "failed" | "expired" | "rejected";

/**
 * A provider status that the same request will get again: any 4xx except 408 (request timeout)
 * and 429 (rate limited). A bad address, an unverified sender or a wrong key is not worth two
 * hours of retries.
 */
export function isPermanentStatus(status: number | null | undefined): boolean {
  return typeof status === "number" && status >= 400 && status <= 499 && status !== 408 && status !== 429;
}

export interface Outcome {
  push: ChannelResult;
  email: ChannelResult;
  /** Texts (0.8). Absent = not attempted. */
  sms?: ChannelResult;
  /** Short reasons for the failed channels, e.g. `push: 500`. Never contains secrets or addresses. */
  reasons?: string[];
}

export interface DispatchSummary {
  processed: number;
  pushed: number;
  emailed: number;
  texted: number;
  failed: number;
}

/** Undelivered rows older than this stop being retried. */
export const ABANDON_AFTER_MS = 2 * 60 * 60 * 1000;
const MAX_ERROR_LENGTH = 200;

export const attempted = (r: ChannelResult) => r !== "skipped";
/** True when at least one channel was attempted and none of them got through. */
export function allFailed(o: Outcome): boolean {
  const tried = [o.push, o.email, o.sms ?? "skipped"].filter(attempted);
  return tried.length > 0 && !tried.includes("sent");
}

/** Keeps `delivery_error` short and free of anything that looks like a credential or address. */
export function shortError(reasons: string[] | undefined): string {
  const text = (reasons ?? [])
    .map((r) => r.replace(/[^\w :.-]+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("; ");
  return (text || "delivery failed").slice(0, MAX_ERROR_LENGTH);
}

export interface DeliveryDecision {
  /** Set `delivered_at` (true) or leave it null so a later run retries (false). */
  delivered: boolean;
  error: string | null;
}

/**
 * What to record for one notification.
 * - nothing attempted, or anything sent → delivered, no error (so it is never retried forever)
 * - every attempted channel failed → error recorded; left undelivered for a retry unless the
 *   failure is permanent (subscriptions gone, request refused with a 4xx other than 408 / 429)
 *   or the row is older than two hours (abandoned).
 */
export function decideDelivery(outcome: Outcome, createdAt: string, now: Date): DeliveryDecision {
  if (!allFailed(outcome)) return { delivered: true, error: null };
  const retryable = outcome.push === "failed" || outcome.email === "failed" || outcome.sms === "failed";
  const created = new Date(createdAt).getTime();
  const tooOld = !Number.isFinite(created) || now.getTime() - created > ABANDON_AFTER_MS;
  return { delivered: !retryable || tooOld, error: shortError(outcome.reasons) };
}

export function summarize(outcomes: Outcome[]): DispatchSummary {
  return {
    processed: outcomes.length,
    pushed: outcomes.filter((o) => o.push === "sent").length,
    emailed: outcomes.filter((o) => o.email === "sent").length,
    texted: outcomes.filter((o) => o.sms === "sent").length,
    failed: outcomes.filter(allFailed).length,
  };
}
