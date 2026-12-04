// Late-cancellation fees (0.8): what the screens show, matching charge_cancel_fee in migration 22. Pure.
import { num, type Job, type Quote } from "@/lib/types";

/**
 * Outcome of cancelling right now, using the rate-card hours stored on the job's quote.
 * 0.8: a late cancellation costs the clean's late-cancellation fee (agreed at booking, never more
 * than the clean's price). A deposit that was paid counts toward it; `extraFee` is the rest, charged
 * to the card on file. Cleans booked before the fee existed have none.
 */
export function cancelOutcome(job: Job, now = Date.now()) {
  const freeHours = job.quote?.cancel_free_hours != null ? num(job.quote.cancel_free_hours) : 48;
  const hoursBefore = (new Date(job.scheduled_window).getTime() - now) / 3_600_000;
  const refund = hoursBefore >= freeHours;
  const deposit = num(job.deposit_amount);
  const fee = refund ? 0 : Math.min(num(job.late_cancel_fee ?? 0), num(job.estimated_price));
  // A plan visit's deposit that was never collected doesn't count toward the fee.
  const depositPaid = ["due", "failed", "checking"].includes(job.deposit_status ?? "") ? 0 : deposit;
  const extraFee = Math.max(0, Math.round((fee - depositPaid) * 100) / 100);
  return { freeHours, hoursBefore, refund, deposit, fee, extraFee: extraFee >= 0.5 ? extraFee : 0 };
}

/** The late-cancellation fee for a quote: never more than the clean itself. 0 before migration 22. */
export const lateFee = (quote: Pick<Quote, "late_cancel_fee" | "total">) =>
  Math.max(0, Math.min(Number(quote.late_cancel_fee) || 0, Number(quote.total) || 0));
