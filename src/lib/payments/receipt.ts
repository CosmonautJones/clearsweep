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

/**
 * What the database writes on a payment row whose charge got no clear answer from the bank
 * (`private.park_unknown_outcomes`). It is the only sign of that state a customer can read today:
 * the real flag, `payment_tasks.outcome_unknown`, is owner-only.
 */
export const CHECKING_FAILURE_MESSAGE = "We could not confirm this payment and are checking it.";

/**
 * Fallback only. The database now says `'checking'` on `jobs.balance_status` / `deposit_status`
 * (see `owedOnJob`), which is what the screens go by. A payment row has no such status, so the
 * receipt row (and a job read before the flag existed) still recognises the marker text here,
 * in this one function.
 */
export const isCheckingMessage = (failureMessage: string | null | undefined) => (failureMessage ?? "").trim() === CHECKING_FAILURE_MESSAGE;

/** A "failed" row that isn't a decline: nobody knows yet whether the bank took the money. */
export const isChecking = (p: Pick<Payment, "status"> & { failure_message?: string | null }) =>
  statusOf(p) === "failed" && isCheckingMessage(p.failure_message);

export function statusLabel(p: Pick<Payment, "kind" | "status"> & { failure_message?: string | null; method_label?: string | null }): { text: string; tone: ReceiptTone } {
  const s = statusOf(p);
  if (isChecking(p)) return { text: "Checking", tone: "warn" };
  if (isNotMoney(p)) return { text: "Not charged", tone: "muted" };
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

export function buildReceipt<P extends Pick<Payment, "kind" | "amount" | "status"> & { method_label?: string | null; failure_message?: string | null }>(items: P[]) {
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
  const feeTaken = items.some((p) => p.kind === "cancel_fee" && moved(p));
  const balanceChecking = !hasBalance && balanceRows.some(isChecking);
  const balanceFailed = !hasBalance && !balanceChecking && balanceRows.some((p) => statusOf(p) === "failed");
  const balancePending = !hasBalance && !balanceFailed && !balanceChecking && balanceRows.some((p) => statusOf(p) === "pending");
  const refundPending = !refunded && items.some((p) => p.kind === "refund" && statusOf(p) === "pending");
  const footLabel = refundedTotal > 0
    ? "Paid before refund"
    : hasBalance
    ? "Total paid"
    : refunded
      ? "Total paid (after refund)"
      : feeTaken
        ? "Total paid (late-cancellation fee)"
      : kept
        ? "Total paid (deposit kept)"
        : balanceChecking
          ? "Paid so far · checking the balance"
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
/** `checking`: the last charge has an unknown outcome and the owner is looking it up in Stripe. */
export type BalanceStatus = "due" | "paid" | "failed" | "checking";

/** `jobs.balance_status`, or null when the column is absent / empty (simulated mode, older databases). */
export function balanceStatus(job: Pick<Job, "balance_status">): BalanceStatus | null {
  const s = job.balance_status;
  return s === "due" || s === "paid" || s === "failed" || s === "checking" ? s : null;
}

const cleanStatus = (v: unknown): BalanceStatus | null => (v === "due" || v === "paid" || v === "failed" || v === "checking" ? v : null);
const open = (s: BalanceStatus | null): s is "due" | "failed" | "checking" => s === "due" || s === "failed" || s === "checking";

/** What is still owed after the deposit. */
export const balanceOwed = (job: Pick<Job, "estimated_price" | "deposit_amount">) =>
  Math.max(0, cents(Number(job.estimated_price) - Number(job.deposit_amount)));

export interface Owed {
  /** `deposit`: the deposit of an auto-scheduled plan visit. */
  kind: "balance" | "deposit";
  status: "due" | "failed" | "checking";
  amount: number;
}

/**
 * The charge Stripe hasn't collected on a job, if any: the owner can retry it or record an offline
 * payment while it is due or failed. Null in simulated mode and on older databases.
 */
export function owedOnJob(job: Pick<Job, "balance_status" | "deposit_status" | "estimated_price" | "deposit_amount">): Owed | null {
  const b = cleanStatus(job.balance_status);
  if (open(b)) return { kind: "balance", status: b, amount: balanceOwed(job) };
  const d = cleanStatus(job.deposit_status);
  if (open(d)) return { kind: "deposit", status: d, amount: Math.max(0, cents(Number(job.deposit_amount))) };
  return null;
}

// ---------- Owner: unpaid list ----------
export interface UnpaidItem {
  jobId: string;
  customerId: string | null;
  kind: "balance" | "deposit";
  /** `failed` covers an unknown outcome too: see `outcomeUnknown`. */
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
      status: r.status === "failed" || r.status === "checking" ? "failed" : "due",
      amount,
      lastError: typeof r.last_error === "string" && r.last_error.trim() ? r.last_error.trim() : null,
      nextAttemptAt: typeof r.next_attempt_at === "string" ? r.next_attempt_at : null,
      outcomeUnknown: r.outcome_unknown === true || r.status === "checking",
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
      if (!o) return [];
      const checking = o.status === "checking";
      return [{ jobId: j.id, customerId: j.customer_id, kind: o.kind, status: o.status === "due" ? "due" : "failed", amount: o.amount, lastError: null, nextAttemptAt: null, outcomeUnknown: checking }];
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

/** A Stripe payment / refund id as `owner_resolve_unknown_payment` accepts it (same pattern as the SQL). */
export const isStripeMoneyId = (v: string) => /^(pi|re|pyr)_[A-Za-z0-9_]+$/.test(v.trim());

// ---------- Customer: what to say about an uncollected charge ----------
export type OwedNotice = "none" | "charging" | "failed" | "checking";

/**
 * `checking`: the last attempt has no clear answer (no retry is offered: it could charge twice).
 * `retryQueued`: the customer just saved a card and the server accepted the retry.
 */
export function owedNotice(input: { cancelled: boolean; owed: Owed | null; checking: boolean; retryQueued: boolean }): OwedNotice {
  if (input.cancelled || !input.owed) return "none";
  if (input.owed.status === "due") return "charging";
  if (input.owed.status === "checking" || input.checking) return "checking";
  return input.retryQueued ? "charging" : "failed";
}

/** "balance" / "deposit for this visit": the words for what is owed. */
export const owedWords = (kind: Owed["kind"]) => (kind === "deposit" ? "deposit for this visit" : "balance");

/** Whose card a refund went back to, in the reader's terms. */
export const refundedLabel = (role: string | null | undefined) => (role === "owner" ? "Refunded to the customer's card" : "Refunded to your card");

// ---------- Owner: money with no clean to act on ----------
/** `owner_overview().unpaid_detached`: owed on a clean that no longer exists (account deleted). Write-off only. */
export interface DetachedItem {
  taskId: string;
  kind: "balance" | "deposit" | "refund";
  amount: number;
  outcomeUnknown: boolean;
  /** False while the charge is still with Stripe: it can't be closed yet. Absent on older databases = allowed. */
  canWriteOff: boolean;
  lastError: string | null;
  createdAt: string | null;
}

export const STILL_WITH_STRIPE = "This charge is still with Stripe";
export function detachedFromOverview(raw: unknown): DetachedItem[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((r) => r && typeof r.task_id === "string")
    .map((r) => ({
      taskId: r.task_id as string,
      kind: r.kind === "refund" ? "refund" : r.kind === "deposit_visit" || r.kind === "deposit" ? "deposit" : "balance",
      amount: cents(Number(r.amount) || 0),
      outcomeUnknown: r.outcome_unknown === true || r.status === "checking",
      canWriteOff: r.can_write_off !== false,
      lastError: typeof r.last_error === "string" && r.last_error.trim() ? r.last_error.trim() : null,
      createdAt: typeof r.created_at === "string" ? r.created_at : null,
    }));
}

/** `owner_overview().uncollected_forfeits`: late cancellations / no-shows whose fee was never taken. Display only. */
export interface ForfeitItem {
  jobId: string;
  customerId: string | null;
  amount: number;
  cancelledAt: string | null;
  reason: string | null;
}
export function forfeitsFromOverview(raw: unknown): ForfeitItem[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((r) => r && typeof r.job_id === "string")
    .map((r) => ({
      jobId: r.job_id as string,
      customerId: typeof r.customer_id === "string" ? r.customer_id : null,
      amount: cents(Number(r.amount) || 0),
      cancelledAt: typeof r.cancelled_at === "string" ? r.cancelled_at : null,
      reason: typeof r.cancel_reason === "string" && r.cancel_reason.trim() ? r.cancel_reason.trim() : null,
    }));
}

/** Receipt rows that record money that was never taken (not charges, not failures). */
export const isNotMoney = (p: { status?: string; method_label?: string | null }) =>
  p.status === "cancelled" && /^(waived|not collected)/i.test((p.method_label ?? "").trim());

/** `owner_payment_notes(p_job_id)` rows → note by payment id (the owner's own "paid offline" notes). */
export function notesByPayment(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (const r of raw as Record<string, unknown>[]) {
    if (r && typeof r.payment_id === "string" && typeof r.note === "string" && r.note.trim()) out[r.payment_id] = r.note.trim();
  }
  return out;
}

/** A late-cancellation fee the owner may need to act on (0.8, `owner_overview().cancel_fees`). */
export interface CancelFeeItem {
  jobId: string;
  customerId: string | null;
  amount: number;
  /** due: charging now; failed: the card was declined; checking: may have gone through; not_collected: no card agreed to it. */
  status: "due" | "failed" | "checking" | "not_collected";
  lastError: string | null;
  cancelledAt: string | null;
  reason: string | null;
}

const FEE_STATUSES = ["due", "failed", "checking", "not_collected"] as const;

export function cancelFeesFromOverview(raw: unknown): CancelFeeItem[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((r) => r && typeof r.job_id === "string" && (FEE_STATUSES as readonly unknown[]).includes(r.status))
    .map((r) => ({
      jobId: r.job_id as string,
      customerId: typeof r.customer_id === "string" ? r.customer_id : null,
      amount: cents(Number(r.amount) || 0),
      status: r.status as CancelFeeItem["status"],
      lastError: typeof r.last_error === "string" && r.last_error.trim() ? r.last_error.trim() : null,
      cancelledAt: typeof r.cancelled_at === "string" ? r.cancelled_at : null,
      reason: typeof r.cancel_reason === "string" && r.cancel_reason.trim() ? r.cancel_reason.trim() : null,
    }));
}

/** What the owner can do with a fee: retry a declined one; waive any but one that may already have been charged. */
export const feeActions = (f: Pick<CancelFeeItem, "status">) => ({ retry: f.status === "failed", waive: f.status !== "checking" });
