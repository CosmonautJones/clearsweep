import { describe, expect, it } from "vitest";
import { cancelOutcome, lateFee } from "./fees";
import { formatUsPhone } from "./format";
import { cancelFeesFromOverview, feeActions, buildReceipt } from "./payments/receipt";
import { TASK_KINDS } from "./payments/db";
import type { Job } from "./types";

const START = "2026-12-10T17:00:00Z";
const at = (hoursBefore: number) => new Date(START).getTime() - hoursBefore * 3_600_000;
const job = (over: Partial<Job> = {}) =>
  ({
    scheduled_window: START,
    quote: { cancel_free_hours: 48 },
    deposit_amount: 30,
    deposit_status: "paid",
    estimated_price: 150,
    late_cancel_fee: 40,
    ...over,
  }) as unknown as Job;

describe("cancelOutcome", () => {
  it("is free (deposit refunded) outside the window", () => {
    expect(cancelOutcome(job(), at(49))).toMatchObject({ refund: true, fee: 0, extraFee: 0 });
  });
  it("charges the shortfall over a paid deposit inside the window", () => {
    expect(cancelOutcome(job(), at(10))).toMatchObject({ refund: false, fee: 40, extraFee: 10 });
  });
  it("charges nothing more when the deposit already covers the fee", () => {
    expect(cancelOutcome(job({ deposit_amount: 60 }), at(10))).toMatchObject({ fee: 40, extraFee: 0 });
  });
  it("never charges more than the clean", () => {
    expect(cancelOutcome(job({ estimated_price: 20, deposit_amount: 0 }), at(10))).toMatchObject({ fee: 20, extraFee: 20 });
  });
  it("doesn't count a plan visit's deposit that was never collected", () => {
    expect(cancelOutcome(job({ deposit_status: "failed" }), at(10)).extraFee).toBe(40);
  });
  it("has no fee on a clean booked before fees existed", () => {
    expect(cancelOutcome(job({ late_cancel_fee: null }), at(10))).toMatchObject({ fee: 0, extraFee: 0 });
  });
  it("drops a leftover under 50 cents", () => {
    expect(cancelOutcome(job({ deposit_amount: 39.7 }), at(10)).extraFee).toBe(0);
  });
});

describe("booking terms", () => {
  it("shows the fee, never more than the clean, and none on an older database", () => {
    expect(lateFee({ late_cancel_fee: 40, total: 150 })).toBe(40);
    expect(lateFee({ late_cancel_fee: 40, total: 25 })).toBe(25);
    expect(lateFee({ total: 150 })).toBe(0);
  });
});

describe("owner fee list", () => {
  it("reads fees from the overview, skipping rows it doesn't understand", () => {
    const fees = cancelFeesFromOverview([
      { job_id: "j1", customer_id: "u1", amount: "10.004", status: "failed", last_error: " Card declined ", cancelled_at: "2026-12-09T10:00:00Z", cancel_reason: "" },
      { job_id: "j2", amount: 40, status: "not_collected" },
      { job_id: "j3", amount: 40, status: "succeeded" },
      { amount: 40, status: "due" },
    ]);
    expect(fees).toHaveLength(2);
    expect(fees[0]).toMatchObject({ amount: 10, lastError: "Card declined", reason: null });
    expect(cancelFeesFromOverview(undefined)).toEqual([]);
  });
  it("retries only a declined fee and never waives one that may have been charged", () => {
    expect(feeActions({ status: "failed" })).toEqual({ retry: true, waive: true });
    expect(feeActions({ status: "due" })).toEqual({ retry: false, waive: true });
    expect(feeActions({ status: "not_collected" })).toEqual({ retry: false, waive: true });
    expect(feeActions({ status: "checking" })).toEqual({ retry: false, waive: false });
  });
});

describe("receipts", () => {
  it("labels a late fee that was taken", () => {
    const r = buildReceipt([
      { kind: "deposit", amount: 30, status: "succeeded" },
      { kind: "cancel_fee", amount: 10, status: "succeeded" },
    ] as never[]);
    expect(r.footLabel).toBe("Total paid (late-cancellation fee)");
    expect(r.totalPaid).toBe(40);
  });
  it("doesn't count a waived fee", () => {
    const r = buildReceipt([
      { kind: "deposit", amount: 30, status: "succeeded" },
      { kind: "cancel_fee", amount: 10, status: "cancelled", method_label: "Waived" },
    ] as never[]);
    expect(r.totalPaid).toBe(30);
  });
  it("lets the payment runner charge tips and fees", () => {
    expect(TASK_KINDS).toEqual(expect.arrayContaining(["tip", "cancel_fee"]));
  });
});

describe("formatUsPhone", () => {
  it("formats a stored US number and leaves anything else", () => {
    expect(formatUsPhone("+17345550123")).toBe("(734) 555-0123");
    expect(formatUsPhone("+447700900123")).toBe("+447700900123");
    expect(formatUsPhone(null)).toBe("");
  });
});
