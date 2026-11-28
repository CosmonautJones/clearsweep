// Receipt maths and wording for a job's `payments` rows. Pure.
import type { Job, Payment } from "@/lib/types";

export type PaymentStatus = NonNullable<Payment["status"]>;
export type ReceiptTone = "good" | "warn" | "bad" | "muted";

/** Rows written before phase 3 have no status: they are money that moved. */
export const statusOf = (p: Pick<Payment, "status">): PaymentStatus => p.status ?? "succeeded";

/**
 * What a row adds to "paid": only `succeeded` rows count. `forfeit` merely records that the deposit
 * already paid was kept, and legacy `authorization` was a hold. A simulated refund is a succeeded
 * negative row (so it nets off, as before); a Stripe refund row is `pending` then `refunded` and is
 * reported separately (see `refundedTotal`).
 */
export function countedAmount(p: Pick<Payment, "kind" | "amount" | "status">): number {
  if (p.kind === "forfeit" || p.kind === "authorization") return 0;
  return statusOf(p) === "succeeded" ? p.amount : 0;
}

export function statusLabel(p: Pick<Payment, "kind" | "status">): { text: string; tone: ReceiptTone } {
  const s = statusOf(p);
  if (s === "pending") return { text: "Pending", tone: "warn" };
  if (s === "failed") return { text: "Failed", tone: "bad" };
  if (s === "cancelled") return { text: "Cancelled", tone: "muted" };
  if (s === "refunded" || p.kind === "refund") return { text: "Refunded", tone: "good" };
  if (p.kind === "forfeit" || p.kind === "authorization") return { text: "No charge", tone: "muted" };
  return { text: "Paid", tone: "good" };
}

const cents = (n: number) => Math.round(n * 100) / 100;

export interface ReceiptRow<P> {
  p: P;
  /** What this row added to the total (0 for pending, failed and cancelled rows). */
  counted: number;
  /** Total paid after this row. */
  running: number;
  status: { text: string; tone: ReceiptTone };
}

/** `owner_mark_paid_offline` records the balance as a succeeded adjustment with this method label. */
export const isPaidOffline = (p: Pick<Payment, "kind"> & { method_label?: string | null }) =>
  p.kind === "adjustment" && /^paid offline$/i.test((p.method_label ?? "").trim());

export function buildReceipt<P extends Pick<Payment, "kind" | "amount" | "status"> & { method_label?: string | null }>(items: P[]) {
  let running = 0;
  const rows: ReceiptRow<P>[] = items.map((p) => {
    const counted = countedAmount(p);
    running = cents(running + counted);
    return { p, counted, running, status: statusLabel(p) };
  });
  const moved = (p: P) => countedAmount(p) !== 0;
  // Stripe refunds that have gone back to the card (positive dollars), shown beside the total.
  const refundedTotal = cents(items.reduce((a, p) => a + (p.kind === "refund" && statusOf(p) === "refunded" ? Math.abs(p.amount) : 0), 0));
  const balanceRows = items.filter((p) => p.kind === "balance" || p.kind === "capture" || isPaidOffline(p));
  const hasBalance = balanceRows.some(moved);
  const refunded = items.some((p) => p.kind === "refund" && moved(p));
  const kept = items.some((p) => p.kind === "forfeit");
  const balanceFailed = !hasBalance && balanceRows.some((p) => statusOf(p) === "failed");
  const balancePending = !hasBalance && !balanceFailed && balanceRows.some((p) => statusOf(p) === "pending");
  const refundPending = !refunded && items.some((p) => p.kind === "refund" && statusOf(p) === "pending");
  const footLabel = refundedTotal > 0
    ? "Paid before refund"
    : hasBalance
    ? "Total paid"
    : refunded
      ? "Total paid (after refund)"
      : kept
        ? "Total paid (deposit kept)"
        : balanceFailed
          ? "Paid so far · balance not paid yet"
          : balancePending
            ? "Paid so far · balance pending"
            : refundPending
              ? "Paid so far · refund on its way"
              : "Paid so far · balance after walk-through";
  return { rows, totalPaid: running, footLabel, refundedTotal };
}

// ---------- Balances ----------
export type BalanceStatus = "due" | "paid" | "failed";

/** `jobs.balance_status`, or null when the column is absent / empty (simulated mode, older databases). */
export function balanceStatus(job: Pick<Job, "balance_status">): BalanceStatus | null {
  const s = job.balance_status;
  return s === "due" || s === "paid" || s === "failed" ? s : null;
}

const cleanStatus = (v: unknown): BalanceStatus | null => (v === "due" || v === "paid" || v === "failed" ? v : null);

/** What is still owed after the deposit. */
export const balanceOwed = (job: Pick<Job, "estimated_price" | "deposit_amount">) =>
  Math.max(0, cents(Number(job.estimated_price) - Number(job.deposit_amount)));

export interface Owed {
  /** `deposit`: the deposit of an auto-scheduled plan visit. */
  kind: "balance" | "deposit";
  status: "due" | "failed";
  amount: number;
}

/**
 * The charge Stripe hasn't collected on a job, if any: the owner can retry it or record an offline
 * payment while it is due or failed. Null in simulated mode and on older databases.
 */
export function owedOnJob(job: Pick<Job, "balance_status" | "deposit_status" | "estimated_price" | "deposit_amount">): Owed | null {
  const b = cleanStatus(job.balance_status);
  if (b === "due" || b === "failed") return { kind: "balance", status: b, amount: balanceOwed(job) };
  const d = cleanStatus(job.deposit_status);
  if (d === "due" || d === "failed") return { kind: "deposit", status: d, amount: Math.max(0, cents(Number(job.deposit_amount))) };
  return null;
}

// ---------- Owner: unpaid list ----------
export interface UnpaidItem {
  jobId: string;
  customerId: string | null;
  kind: "balance" | "deposit";
  status: "due" | "failed";
  amount: number;
  /** Why the last attempt failed, when the server says. */
  lastError: string | null;
  nextAttemptAt: string | null;
  /** The last charge may have gone through: it must be checked in Stripe before any retry. */
  outcomeUnknown: boolean;
}

const order = (items: UnpaidItem[]) =>
  // Failed first (they need a person), then the largest.
  [...items].sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || b.amount - a.amount);

/** `owner_overview().unpaid`, or null when this database doesn't report it (then read the jobs instead). */
export function unpaidFromOverview(raw: unknown): UnpaidItem[] | null {
  if (!Array.isArray(raw)) return null;
  const out: UnpaidItem[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r.job_id !== "string") continue;
    const amount = cents(Number(r.amount) || 0);
    out.push({
      jobId: r.job_id,
      customerId: typeof r.customer_id === "string" ? r.customer_id : null,
      kind: r.kind === "deposit_visit" || r.kind === "deposit" ? "deposit" : "balance",
      status: r.status === "failed" ? "failed" : "due",
      amount,
      lastError: typeof r.last_error === "string" && r.last_error.trim() ? r.last_error.trim() : null,
      nextAttemptAt: typeof r.next_attempt_at === "string" ? r.next_attempt_at : null,
      outcomeUnknown: r.outcome_unknown === true,
    });
  }
  return order(out);
}

export function unpaidFromJobs(
  jobs: (Pick<Job, "id" | "customer_id" | "balance_status" | "deposit_status" | "estimated_price" | "deposit_amount">)[],
): UnpaidItem[] {
  return order(
    jobs.flatMap((j) => {
      const o = owedOnJob(j);
      return o ? [{ jobId: j.id, customerId: j.customer_id, kind: o.kind, status: o.status, amount: o.amount, lastError: null, nextAttemptAt: null, outcomeUnknown: false }] : [];
    }),
  );
}

export function unpaidSummary(items: UnpaidItem[]) {
  return { count: items.length, failed: items.filter((i) => i.status === "failed").length, unknown: items.filter((i) => i.outcomeUnknown).length, total: cents(items.reduce((a, i) => a + i.amount, 0)) };
}

// ---------- Card on file ----------
const BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  american_express: "American Express",
  discover: "Discover",
  diners: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
};

/** "Visa •••• 4242", or null when no card is saved. */
export function cardLabel(brand: string | null | undefined, last4: string | null | undefined): string | null {
  const l4 = (last4 ?? "").trim();
  if (!/^\d{4}$/.test(l4)) return null;
  const b = (brand ?? "").trim().toLowerCase();
  const name = BRANDS[b] ?? (b ? b.split(/[_\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") : "Card");
  return `${name} •••• ${l4}`;
}

/** A Stripe PaymentIntent or Refund id, as the owner copies it from the dashboard. */
export const isStripeMoneyId = (v: string) => /^(pi|re)_[A-Za-z0-9]{6,}$/.test(v.trim());
