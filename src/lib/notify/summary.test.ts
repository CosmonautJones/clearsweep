import { describe, expect, it } from "vitest";
import { ABANDON_AFTER_MS, allFailed, decideDelivery, isPermanentStatus, shortError, summarize, type Outcome } from "./summary";

const now = new Date("2026-11-30T12:00:00Z");
const fresh = new Date(now.getTime() - 5 * 60_000).toISOString();
const old = new Date(now.getTime() - ABANDON_AFTER_MS - 1000).toISOString();
const o = (push: Outcome["push"], email: Outcome["email"], reasons: string[] = []): Outcome => ({ push, email, reasons });

describe("allFailed", () => {
  it("is true only when something was tried and nothing got through", () => {
    expect(allFailed(o("skipped", "skipped"))).toBe(false);
    expect(allFailed(o("sent", "failed"))).toBe(false);
    expect(allFailed(o("failed", "sent"))).toBe(false);
    expect(allFailed(o("failed", "skipped"))).toBe(true);
    expect(allFailed(o("expired", "failed"))).toBe(true);
    expect(allFailed(o("expired", "skipped"))).toBe(true);
  });
});

describe("decideDelivery", () => {
  it("marks delivered with no error when no channel applied", () => {
    expect(decideDelivery(o("skipped", "skipped"), fresh, now)).toEqual({ delivered: true, error: null });
  });
  it("marks delivered with no error when any channel got through", () => {
    expect(decideDelivery(o("sent", "skipped"), fresh, now)).toEqual({ delivered: true, error: null });
    expect(decideDelivery(o("failed", "sent", ["push: 500"]), fresh, now)).toEqual({ delivered: true, error: null });
    expect(decideDelivery(o("sent", "failed", ["email: 422"]), fresh, now)).toEqual({ delivered: true, error: null });
  });
  it("leaves a recent total failure undelivered so it is retried", () => {
    expect(decideDelivery(o("failed", "failed", ["push: 500", "email: timeout"]), fresh, now)).toEqual({
      delivered: false,
      error: "push: 500; email: timeout",
    });
  });
  it("abandons a total failure once the row is over two hours old", () => {
    expect(decideDelivery(o("skipped", "failed", ["email: 500"]), old, now)).toEqual({ delivered: true, error: "email: 500" });
    const edge = new Date(now.getTime() - ABANDON_AFTER_MS + 1000).toISOString();
    expect(decideDelivery(o("skipped", "failed", ["email: 500"]), edge, now).delivered).toBe(false);
    expect(decideDelivery(o("skipped", "failed", ["email: 500"]), "not a date", now).delivered).toBe(true);
  });
  it("doesn't retry when the only failure is expired subscriptions", () => {
    expect(decideDelivery(o("expired", "skipped", ["push: subscription expired"]), fresh, now)).toEqual({
      delivered: true,
      error: "push: subscription expired",
    });
    expect(decideDelivery(o("expired", "failed", ["push: subscription expired", "email: 500"]), fresh, now).delivered).toBe(false);
  });
});

describe("permanent provider errors", () => {
  it("treats 4xx as final, except 408 and 429", () => {
    for (const status of [400, 401, 403, 404, 413, 422, 499]) expect(isPermanentStatus(status), String(status)).toBe(true);
    for (const status of [408, 429, 500, 502, 503, 200, 301, 399, null, undefined]) expect(isPermanentStatus(status), String(status)).toBe(false);
  });
  it("marks a refused notification delivered, with the reason, instead of retrying it", () => {
    expect(allFailed(o("skipped", "rejected"))).toBe(true);
    expect(decideDelivery(o("skipped", "rejected", ["email: 422"]), fresh, now)).toEqual({ delivered: true, error: "email: 422" });
    expect(decideDelivery(o("rejected", "rejected", ["push: 403", "email: 401"]), fresh, now)).toEqual({ delivered: true, error: "push: 403; email: 401" });
    expect(decideDelivery(o("expired", "rejected", ["push: subscription expired", "email: 422"]), fresh, now).delivered).toBe(true);
    // Anything still worth retrying keeps the row open.
    expect(decideDelivery(o("failed", "rejected", ["push: 500", "email: 422"]), fresh, now).delivered).toBe(false);
    expect(decideDelivery(o("rejected", "failed", ["push: 403", "email: 429"]), fresh, now).delivered).toBe(false);
    expect(decideDelivery(o("sent", "rejected", ["email: 422"]), fresh, now)).toEqual({ delivered: true, error: null });
  });
});

describe("shortError", () => {
  it("joins reasons, strips odd characters and caps the length", () => {
    expect(shortError(["push: 500", "email: timeout"])).toBe("push: 500; email: timeout");
    expect(shortError(["email: <re_123@x>\n{\"key\":1}"])).toBe("email: re_123 x key :1");
    expect(shortError([])).toBe("delivery failed");
    expect(shortError(undefined)).toBe("delivery failed");
    expect(shortError(Array(100).fill("push: 500")).length).toBe(200);
  });
});

describe("summarize", () => {
  it("counts notifications per result", () => {
    expect(summarize([])).toEqual({ processed: 0, pushed: 0, emailed: 0, texted: 0, failed: 0 });
    expect(
      summarize([o("sent", "sent"), o("sent", "failed"), o("skipped", "sent"), o("skipped", "skipped"), o("failed", "failed"), o("expired", "skipped")]),
    ).toEqual({ processed: 6, pushed: 2, emailed: 2, texted: 0, failed: 2 });
  });
});
