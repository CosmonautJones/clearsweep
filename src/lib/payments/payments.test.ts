import { describe, expect, it } from "vitest";
import { IDLE, MIN_CHARGE_CENTS, POLL_DELAYS_MS, REDIRECT_FAILED, canPay, chargeCents, dropsRequest, failureState, fallsBackToForm, payWith, redirectFailed, isBusy, showsForm, stripStripeParams, toCents, transition, type CheckoutEvent, type CheckoutState } from "./checkoutMachine";
import { MESSAGES, mapFailure, moneyOf } from "./failures";
import { CARD_NOT_SAVED, cardOutcome, mayRetry, setupReturn } from "./cardFlow";
import { lookupToken, matchingToken, tokenExpiry, tokenNeedsRefresh } from "./locationToken";
import { cleanKey, isMissingColumn, isStripeTestKey, resolvePaymentsMode } from "./mode";
import { CHECKING_FAILURE_MESSAGE, balanceStatus, STILL_WITH_STRIPE, detachedFromOverview, forfeitsFromOverview, isNotMoney, notesByPayment, buildReceipt, cardLabel, countedAmount, isChecking, isStripeMoneyId, owedNotice, owedOnJob, owedWords, refundedLabel, statusLabel, unpaidFromJobs, unpaidFromOverview, unpaidSummary } from "./receipt";
import { kindLook, kindTitle } from "@/components/notifications/kinds";
import type { Payment } from "@/lib/types";

describe("resolvePaymentsMode", () => {
  const key = "pk_test_abc123";
  it("is always simulated in the demo, whatever the database and key say", () => {
    expect(resolvePaymentsMode({ appMode: "demo", dbMode: "stripe", publishableKey: key })).toBe("simulated");
  });
  it("follows the database in live mode", () => {
    expect(resolvePaymentsMode({ appMode: "live", dbMode: "simulated", publishableKey: key })).toBe("simulated");
    expect(resolvePaymentsMode({ appMode: "live", dbMode: "stripe", publishableKey: key })).toBe("stripe");
    expect(resolvePaymentsMode({ appMode: "live", dbMode: "stripe", publishableKey: "pk_live_abc" })).toBe("stripe");
  });
  it("treats a missing column / unknown value as simulated", () => {
    for (const dbMode of [undefined, null, "", "STRIPE", 1]) expect(resolvePaymentsMode({ appMode: "live", dbMode, publishableKey: key })).toBe("simulated");
  });
  it("is unavailable when the database wants Stripe but there is no usable publishable key", () => {
    for (const k of [undefined, null, "", "  ", "sk_test_secret", "pk_test_", "nonsense"])
      expect(resolvePaymentsMode({ appMode: "live", dbMode: "stripe", publishableKey: k })).toBe("unavailable");
  });
  it("never accepts a secret key and spots test keys", () => {
    expect(cleanKey("sk_live_x")).toBeNull();
    expect(cleanKey(" pk_test_x1 ")).toBe("pk_test_x1");
    expect(isStripeTestKey("pk_test_x1")).toBe(true);
    expect(isStripeTestKey("pk_live_x1")).toBe(false);
    expect(isStripeTestKey("")).toBe(false);
  });
  it("recognises a column that hasn't been migrated in yet", () => {
    expect(isMissingColumn({ code: "42703", message: "column app_settings.payments_mode does not exist" })).toBe(true);
    expect(isMissingColumn({ code: "PGRST204" })).toBe(true);
    expect(isMissingColumn({ message: "column jobs.balance_status does not exist" })).toBe(true);
    expect(isMissingColumn({ code: "PGRST301", message: "JWT expired" })).toBe(false);
    expect(isMissingColumn(null)).toBe(false);
  });
});

describe("mapFailure", () => {
  it("maps no answer to a network failure", () => {
    expect(mapFailure(0, null, "start")).toMatchObject({ code: "network", message: MESSAGES.network });
  });
  // The server sends `refunded` only when the card was charged: true = refunded already,
  // false = charged and the refund is queued, absent = never charged (checkout.ts quoteChanged()).
  const STOCK = "Your quote changed. Review the updated estimate before confirming.";
  it("CS001 `refunded: false` means charged with a refund on its way: never 'not charged'", () => {
    for (const stage of ["start", "complete"] as const) {
      const f = mapFailure(409, { code: "CS001", refunded: false, error: `${STOCK} Your payment is being refunded in full.` }, stage);
      expect(f).toMatchObject({ code: "quote_changed", money: "refunding", spent: true });
      expect(f.message).toMatch(/is being refunded in full/);
      expect(f.message).not.toMatch(/not charged/i);
    }
  });
  it("CS001 `refunded: true` means refunded in full", () => {
    for (const stage of ["start", "complete"] as const) {
      const f = mapFailure(409, { code: "CS001", refunded: true, error: `${STOCK} Your payment has been refunded in full.` }, stage);
      expect(f.money).toBe("refunded");
      expect(f.message).toMatch(/has been refunded in full/);
    }
  });
  it("CS001 without `refunded` means never charged, at either stage (zero-deposit card setups included)", () => {
    for (const stage of ["start", "complete"] as const) {
      const f = mapFailure(409, { code: "CS001", error: STOCK }, stage);
      expect(f.money).toBe("not_charged");
      expect(f.message).toMatch(/not charged/);
      expect(f.message).not.toMatch(/refund/i);
    }
  });
  it("moneyOf reads only real booleans", () => {
    expect([moneyOf(true), moneyOf(false), moneyOf(undefined), moneyOf(null), moneyOf("true")]).toEqual(["refunded", "refunding", "not_charged", "not_charged", "not_charged"]);
  });
  it("a refusal that isn't about the price shows the server's `reason`, never a parsed sentence", () => {
    const f = mapFailure(409, { code: "CS001", refunded: false, error: `${STOCK} Your payment is on its way back to your card.`, reason: "That arrival window has passed." }, "complete");
    expect(f.reason).toBe("That arrival window has passed.");
    expect(f.message).toBe("That arrival window has passed. Your payment is being refunded in full. Banks usually take 5–10 days to show it.");
    expect(failureState(f, "complete")).toMatchObject({ phase: "quote_changed", priceChanged: false, money: "refunding" });
    // Whatever `error` says, without `reason` it is a price change: the sentence is not read.
    for (const error of [STOCK, "That arrival window has passed.", "Anything at all"]) {
      const price = mapFailure(409, { code: "CS001", error }, "start");
      expect(price.reason, error).toBeUndefined();
      expect(price.message, error).toBe(`${MESSAGES.quoteChanged} Your card was not charged.`);
      expect(failureState(price, "start")).toMatchObject({ priceChanged: true, money: "not_charged" });
    }
  });
  it("a payment superseded in another tab: complete answers CS001 with `refunded`, truthfully worded, new request id", () => {
    for (const [refunded, words] of [[true, /has been refunded in full/], [false, /is being refunded in full/]] as const) {
      const f = mapFailure(409, { code: "CS001", refunded, error: STOCK, reason: "This payment was replaced by a newer one." }, "complete");
      expect(f.message).toMatch(words);
      expect(f.message).not.toMatch(/not charged|price changed/i);
      expect(failureState(f, "complete").phase).toBe("quote_changed");
      expect(dropsRequest(f, "complete")).toBe(true);
    }
  });
  it("CS004 carries the earlier job, CS005 is out of area", () => {
    expect(mapFailure(409, { code: "CS004", details: "job-1", error: "x" }, "start")).toMatchObject({ code: "earlier_booking", jobId: "job-1" });
    expect(mapFailure(409, { code: "CS004", error: "Already booked" }, "start")).toMatchObject({ code: "unknown", message: "Already booked" });
    expect(mapFailure(409, { code: "CS005", error: "x" }, "start").code).toBe("out_of_area");
  });
  it("CS006 follows the same money rule and never says 'not charged' about a charged card", () => {
    const none = mapFailure(409, { code: "CS006", error: "This checkout has ended. Start again." }, "start");
    expect(none).toMatchObject({ code: "session_ended", money: "not_charged", spent: true });
    expect(none.message).toMatch(/no new payment was taken/);
    const queued = mapFailure(409, { code: "CS006", error: "x", refunded: false }, "complete");
    expect(queued.money).toBe("refunding");
    expect(queued.message).toMatch(/is being refunded in full/);
    expect(queued.message).not.toMatch(/not charged|no new payment/i);
    const done = mapFailure(409, { code: "CS006", error: "x", refunded: true }, "complete");
    expect(done.money).toBe("refunded");
    expect(done.message).toMatch(/has been refunded in full/);
  });
  it("location, card, auth and configuration codes", () => {
    expect(mapFailure(400, { code: "location_invalid", error: "x" }, "start")).toMatchObject({ code: "location", message: "Choose your address from the suggestions again" });
    expect(mapFailure(402, { code: "card_error", error: "Your card has insufficient funds." }, "start")).toMatchObject({ code: "card", message: "Your card has insufficient funds." });
    expect(mapFailure(401, { code: "unauthorized", error: "x" }, "card").code).toBe("auth");
    expect(mapFailure(503, { code: "not_configured", error: "x" }, "start").code).toBe("not_configured");
    expect(mapFailure(503, { code: "unavailable", error: "x" }, "complete").code).toBe("temporary");
    expect(mapFailure(504, null, "complete").code).toBe("temporary");
  });
  it("an unpaid or unknown checkout at complete means: not paid, stay on the form", () => {
    expect(mapFailure(409, { code: "payment_incomplete", error: "x" }, "complete").code).toBe("not_paid");
    expect(mapFailure(404, { code: "not_found", error: "x" }, "complete").code).toBe("not_paid");
    expect(mapFailure(404, null, "complete").code).toBe("not_paid");
  });
  it("every 409 except 'not paid yet' finishes the request id", () => {
    for (const code of ["CS001", "CS004", "CS005", "CS006", "rejected"] as const)
      expect(mapFailure(409, { code, error: "x", details: "job" }, "start").spent, code).toBe(true);
    expect(mapFailure(409, { code: "payment_incomplete", error: "x" }, "complete").spent).toBeUndefined();
    expect(mapFailure(400, { code: "location_invalid", error: "x" }, "start").spent).toBeUndefined();
    expect(mapFailure(402, { code: "card_error", error: "x" }, "start").spent).toBeUndefined();
    expect(mapFailure(0, null, "complete").spent).toBeUndefined();
    expect(mapFailure(409, { code: "rejected", error: "x" }, "retry").spent).toBeUndefined();
  });
  it("shows the server's own 4xx sentence, never a 5xx body", () => {
    expect(mapFailure(409, { code: "rejected", error: "That window is no longer available" }, "start")).toMatchObject({ code: "unknown", message: "That window is no longer available" });
    expect(mapFailure(500, { code: "server_error", error: "TypeError: x is undefined" }, "start").message).toBe(MESSAGES.unknown);
    expect(mapFailure(500, { error: "stack trace" } as never, "start").message).toBe(MESSAGES.unknown);
  });
});

describe("checkout state machine", () => {
  const run = (events: CheckoutEvent[], from: CheckoutState = IDLE) => events.reduce(transition, from);
  const net = { kind: "error", code: "network", message: "offline" } as const;

  it("happy path: pay → start → confirm → complete → booked", () => {
    expect(run([{ type: "pay" }]).phase).toBe("starting");
    expect(run([{ type: "pay" }, { type: "started" }]).phase).toBe("confirming");
    expect(run([{ type: "pay" }, { type: "started" }, { type: "confirmed" }]).phase).toBe("completing");
    expect(run([{ type: "pay" }, { type: "started" }, { type: "confirmed" }, { type: "booked", jobId: "j" }])).toEqual({ phase: "booked", jobId: "j" });
  });
  it("ignores a second tap while paying", () => {
    for (const phase of ["starting", "confirming", "completing", "processing", "pending", "booked", "quote_changed", "unconfirmed"] as const) {
      const s = { phase, jobId: "j", message: "", refunded: false } as unknown as CheckoutState;
      expect(transition(s, { type: "pay" })).toBe(s);
    }
  });
  it("a card error keeps the form and can be retried", () => {
    const s = run([{ type: "pay" }, { type: "started" }, { type: "card_error", message: "Your card was declined." }]);
    expect(s).toEqual({ phase: "card_error", message: "Your card was declined." });
    expect(showsForm(s)).toBe(true);
    expect(canPay(s, { consent: true, elementReady: true })).toBe(true);
    expect(transition(s, { type: "pay" }).phase).toBe("starting");
  });
  it("needs consent and a ready card form to pay", () => {
    expect(canPay(IDLE, { consent: false, elementReady: true })).toBe(false);
    expect(canPay(IDLE, { consent: true, elementReady: false })).toBe(false);
    expect(canPay(IDLE, { consent: true, elementReady: true })).toBe(true);
    expect(canPay({ phase: "starting" }, { consent: true, elementReady: true })).toBe(false);
  });
  it("processing polls, then promises a notification; a late booking still wins", () => {
    const polling = run([{ type: "pay" }, { type: "started" }, { type: "confirmed" }, { type: "processing" }, { type: "processing" }]);
    expect(polling.phase).toBe("processing");
    expect(isBusy(polling)).toBe(true);
    const pending = transition(polling, { type: "poll_timeout" });
    expect(pending.phase).toBe("pending");
    expect(isBusy(pending)).toBe(false);
    expect(transition(pending, { type: "pay" })).toBe(pending);
    expect(transition(pending, { type: "recheck" }).phase).toBe("completing");
    expect(transition(pending, { type: "booked", jobId: "j" })).toEqual({ phase: "booked", jobId: "j" });
  });
  it("polls for about a minute", () => {
    expect(POLL_DELAYS_MS.reduce((a, b) => a + b, 0)).toBe(60_000);
  });
  it("a failure before Stripe confirms can be retried; after it, only re-checked", () => {
    expect(run([{ type: "pay" }, { type: "fail", failure: net, stage: "start" }])).toEqual({ phase: "error", message: "offline" });
    const after = run([{ type: "pay" }, { type: "started" }, { type: "confirmed" }, { type: "fail", failure: net, stage: "complete" }]);
    expect(after).toEqual({ phase: "unconfirmed", message: "offline" });
    expect(canPay(after, { consent: true, elementReady: true })).toBe(false);
    expect(transition(after, { type: "recheck" }).phase).toBe("completing");
  });
  it("routes each failure to its screen", () => {
    expect(failureState({ kind: "error", code: "quote_changed", money: "refunded", message: "m" }, "complete")).toEqual({ phase: "quote_changed", money: "refunded", message: "m", priceChanged: true });
    expect(failureState({ kind: "error", code: "quote_changed", message: "m" }, "start")).toMatchObject({ phase: "quote_changed", money: "not_charged" });
    expect(failureState({ kind: "error", code: "out_of_area", message: "m" }, "start").phase).toBe("out_of_area");
    expect(failureState({ kind: "error", code: "location", message: "m" }, "start").phase).toBe("location");
    expect(failureState({ kind: "error", code: "earlier_booking", jobId: "j", message: "m" }, "start")).toEqual({ phase: "earlier", jobId: "j" });
    expect(failureState({ kind: "error", code: "card", message: "declined" }, "start")).toEqual({ phase: "card_error", message: "declined" });
    expect(failureState({ kind: "error", code: "not_paid", message: "m" }, "complete").phase).toBe("card_error");
    expect(failureState({ kind: "error", code: "session_ended", message: "m" }, "start").phase).toBe("error");
    expect(failureState({ kind: "error", code: "temporary", message: "m" }, "complete").phase).toBe("unconfirmed");
    expect(failureState({ kind: "error", code: "not_configured", message: "m" }, "start").phase).toBe("error");
  });
  it("an expired session offers a sign-in link before payment and a re-check after it", () => {
    const auth = mapFailure(401, { code: "unauthorized", error: "x" }, "start");
    expect(failureState(auth, "start")).toEqual({ phase: "error", message: MESSAGES.auth, signIn: true });
    expect(failureState(auth, "complete")).toEqual({ phase: "unconfirmed", message: MESSAGES.auth });
  });
  it("the paid request id is kept while the booking is unconfirmed, and dropped when the checkout is over", () => {
    // A 409 the client can't read, after Stripe confirmed: "Check again" must ask about the same id.
    const rejected = mapFailure(409, { code: "rejected", error: "Something the database refused" }, "complete");
    expect(rejected.spent).toBe(true);
    expect(failureState(rejected, "complete").phase).toBe("unconfirmed");
    expect(dropsRequest(rejected, "complete")).toBe(false);
    expect(dropsRequest(net, "complete")).toBe(false);
    expect(dropsRequest(mapFailure(409, { code: "payment_incomplete", error: "x" }, "complete"), "complete")).toBe(false);
    // Before payment the same refusal ends the checkout: a new id is needed.
    expect(dropsRequest(mapFailure(409, { code: "rejected", error: "x" }, "start"), "start")).toBe(true);
    for (const code of ["CS001", "CS005", "CS006"] as const) expect(dropsRequest(mapFailure(409, { code, error: "x" }, "complete"), "complete"), code).toBe(true);
    expect(dropsRequest(net, "start")).toBe(false);
  });
  it("a redirect return that Stripe marks failed is recognised", () => {
    expect(redirectFailed("payment_intent=pi_1&redirect_status=failed")).toBe(true);
    expect(redirectFailed("payment_intent=pi_1&redirect_status=succeeded")).toBe(false);
    expect(redirectFailed("type=one_time")).toBe(false);
    expect(REDIRECT_FAILED).toMatch(/not charged/);
  });
  it("a booking is never undone by a late failure, and reset waits for work in flight", () => {
    const booked: CheckoutState = { phase: "booked", jobId: "j" };
    expect(transition(booked, { type: "fail", failure: net, stage: "complete" })).toBe(booked);
    expect(transition({ phase: "confirming" }, { type: "reset" }).phase).toBe("confirming");
    expect(transition({ phase: "quote_changed", money: "not_charged", message: "", priceChanged: true }, { type: "reset" })).toEqual(IDLE);
    expect(transition(IDLE, { type: "fail", failure: net, stage: "start" })).toBe(IDLE);
  });
  it("money and return-URL helpers", () => {
    expect(toCents(122.4)).toBe(12240);
    expect(toCents(0.07)).toBe(7);
    expect(toCents(19.99)).toBe(1999);
    expect(stripStripeParams("type=one_time&payment_intent=pi_1&payment_intent_client_secret=s&redirect_status=succeeded")).toBe("type=one_time");
    expect(stripStripeParams("setup_intent=seti_1&setup_intent_client_secret=s")).toBe("");
    expect(stripStripeParams("type=one_time&tier=deep")).toBe("type=one_time&tier=deep");
  });
});

describe("location token", () => {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const now = 1_800_000_000_000;
  it("reads the expiry in seconds or milliseconds, and gives up quietly on anything else", () => {
    expect(tokenExpiry(`${b64({ label: "x", exp: now / 1000 + 600 })}.sig`)).toBe(now + 600_000);
    expect(tokenExpiry(`${b64({ exp: now + 5 })}.sig`)).toBe(now + 5);
    expect(tokenExpiry("garbage")).toBeNull();
    expect(tokenExpiry(`${b64({ label: "x" })}.sig`)).toBeNull();
    expect(tokenExpiry(null)).toBeNull();
  });
  it("asks for a refresh when missing or about to lapse, not when unreadable", () => {
    expect(tokenNeedsRefresh(null, now)).toBe(true);
    expect(tokenNeedsRefresh(`${b64({ exp: now / 1000 + 60 })}.s`, now)).toBe(true);
    expect(tokenNeedsRefresh(`${b64({ exp: now / 1000 - 60 })}.s`, now)).toBe(true);
    expect(tokenNeedsRefresh(`${b64({ exp: now / 1000 + 900 })}.s`, now)).toBe(false);
    expect(tokenNeedsRefresh("opaque-token", now)).toBe(false);
  });
  it("only an exact match of the chosen address renews the token", () => {
    const chosen = { address: "1020 Packard St, Ann Arbor, MI", lat: 42.26, lng: -83.73 };
    const results = [
      { label: "1020 Packard Rd, Ann Arbor, MI", lat: 42.26, lng: -83.73, token: "wrong-label" },
      { label: "1020 Packard St, Ann Arbor, MI", lat: 42.3, lng: -83.73, token: "wrong-place" },
      { label: "1020 Packard St, Ann Arbor, MI", lat: 42.26, lng: -83.73, token: "right" },
    ];
    expect(matchingToken(results, chosen)).toBe("right");
    expect(matchingToken(results.slice(0, 2), chosen)).toBeNull();
    expect(matchingToken([{ label: chosen.address, lat: 42.26, lng: -83.73 }], chosen)).toBeNull();
  });
});

describe("receipt", () => {
  const row = (kind: Payment["kind"], amount: number, status?: Payment["status"], method_label = "Visa •••• 4242") => ({ kind, amount, status, method_label });

  it("rows from before the migration (no status) count as paid, exactly as before", () => {
    const r = buildReceipt([row("deposit", 122.4), row("balance", 122.4)]);
    expect(r.totalPaid).toBe(244.8);
    expect(r.rows.map((x) => x.running)).toEqual([122.4, 244.8]);
    expect(r.footLabel).toBe("Total paid");
  });
  it("keeps today's simulated labels", () => {
    expect(buildReceipt([row("deposit", 90)]).footLabel).toBe("Paid so far · balance after walk-through");
    const refunded = buildReceipt([row("deposit", 90), row("refund", -90)]);
    expect(refunded.footLabel).toBe("Total paid (after refund)");
    expect(refunded.totalPaid).toBe(0);
    const kept = buildReceipt([row("deposit", 90), row("forfeit", 90)]);
    expect(kept.footLabel).toBe("Total paid (deposit kept)");
    expect(kept.totalPaid).toBe(90);
  });
  it("counts only succeeded charges in what was paid", () => {
    const r = buildReceipt([row("deposit", 90, "succeeded"), row("balance", 90, "pending")]);
    expect(r.totalPaid).toBe(90);
    expect(r.footLabel).toBe("Paid so far · balance pending");
    const failed = buildReceipt([row("deposit", 90, "succeeded"), row("balance", 90, "failed")]);
    expect(failed.totalPaid).toBe(90);
    expect(failed.footLabel).toBe("Paid so far · balance not paid yet");
    expect(failed.rows[1]).toMatchObject({ counted: 0, running: 90, status: { text: "Failed", tone: "bad" } });
    expect(countedAmount(row("balance", 90, "cancelled"))).toBe(0);
    expect(countedAmount(row("deposit", 90, "refunded"))).toBe(0);
  });
  it("a failed attempt followed by a successful one is paid once", () => {
    const r = buildReceipt([row("deposit", 90, "succeeded"), row("balance", 90, "failed"), row("balance", 90, "succeeded")]);
    expect(r.totalPaid).toBe(180);
    expect(r.footLabel).toBe("Total paid");
  });
  it("a Stripe refund is pending, then shown as refunded beside the paid total", () => {
    const pending = buildReceipt([row("deposit", 90, "succeeded"), row("refund", -90, "pending")]);
    expect(pending.totalPaid).toBe(90);
    expect(pending.footLabel).toBe("Paid so far · refund on its way");
    expect(pending.rows[1].status).toEqual({ text: "Pending", tone: "warn" });
    // Only succeeded rows are summed; the money that went back is reported beside the total.
    const done = buildReceipt([row("deposit", 90, "succeeded"), row("refund", -90, "refunded")]);
    expect(done.totalPaid).toBe(90);
    expect(done.refundedTotal).toBe(90);
    expect(done.footLabel).toBe("Paid before refund");
    expect(pending.refundedTotal).toBe(0);
    expect(buildReceipt([row("deposit", 90), row("refund", -90)]).refundedTotal).toBe(0);
    expect(done.rows[1].status).toEqual({ text: "Refunded", tone: "good" });
  });
  it("a balance marked paid offline closes the receipt", () => {
    const r = buildReceipt([row("deposit", 90, "succeeded"), row("balance", 90, "failed"), row("adjustment", 90, "succeeded", "Paid offline")]);
    expect(r.totalPaid).toBe(180);
    expect(r.footLabel).toBe("Total paid");
  });
  it("labels every status", () => {
    expect(statusLabel(row("deposit", 1)).text).toBe("Paid");
    expect(statusLabel(row("deposit", 1, "succeeded")).text).toBe("Paid");
    expect(statusLabel(row("balance", 1, "pending")).text).toBe("Pending");
    expect(statusLabel(row("balance", 1, "failed")).text).toBe("Failed");
    expect(statusLabel(row("deposit", 1, "refunded")).text).toBe("Refunded");
    expect(statusLabel(row("refund", -1)).text).toBe("Refunded");
    expect(statusLabel(row("balance", 1, "cancelled")).text).toBe("Cancelled");
    expect(statusLabel(row("forfeit", 1)).text).toBe("No charge");
  });
  it("avoids float drift in the running total", () => {
    expect(buildReceipt([row("deposit", 0.1), row("adjustment", 0.2)]).totalPaid).toBe(0.3);
  });
});

describe("balances and cards", () => {
  const job = (o: Record<string, unknown>) => ({ id: "j", customer_id: "c", estimated_price: 244.8, deposit_amount: 122.4, ...o }) as never;
  it("reads balance_status defensively", () => {
    expect(balanceStatus(job({ balance_status: "failed" }))).toBe("failed");
    expect(balanceStatus(job({}))).toBeNull();
    expect(balanceStatus(job({ balance_status: "weird" }))).toBeNull();
  });
  it("finds what is owed: the balance, or a plan visit's deposit", () => {
    expect(owedOnJob(job({ balance_status: "failed" }))).toEqual({ kind: "balance", status: "failed", amount: 122.4 });
    expect(owedOnJob(job({ balance_status: "due" }))).toMatchObject({ status: "due" });
    expect(owedOnJob(job({ deposit_status: "failed" }))).toEqual({ kind: "deposit", status: "failed", amount: 122.4 });
    expect(owedOnJob(job({ balance_status: "paid", deposit_status: "paid" }))).toBeNull();
    expect(owedOnJob(job({}))).toBeNull();
  });
  it("normalises the overview's unpaid list, failed first", () => {
    expect(unpaidFromOverview(undefined)).toBeNull();
    const list = unpaidFromOverview([
      { job_id: "a", customer_id: "c1", kind: "balance", amount: "50.00", status: "queued", attempts: 0, next_attempt_at: null, last_error: null },
      { job_id: "b", customer_id: "c2", kind: "deposit_visit", amount: 30, status: "failed", attempts: 2, next_attempt_at: "2026-12-01T00:00:00Z", last_error: " Card declined " },
      { nonsense: true },
    ])!;
    expect(list.map((i) => i.jobId)).toEqual(["b", "a"]);
    expect(list[0]).toMatchObject({ kind: "deposit", status: "failed", amount: 30, lastError: "Card declined" });
    expect(list[1]).toMatchObject({ kind: "balance", status: "due", amount: 50 });
    expect(unpaidSummary(list)).toEqual({ count: 2, failed: 1, unknown: 0, total: 80 });
    const parked = unpaidFromOverview([{ job_id: "z", customer_id: "c", kind: "balance", amount: 10, status: "failed", outcome_unknown: true, last_error: "Outcome unknown — check Stripe before retrying" }])!;
    expect(parked[0].outcomeUnknown).toBe(true);
    expect(list.every((i) => !i.outcomeUnknown)).toBe(true);
    expect(unpaidSummary(parked).unknown).toBe(1);
    expect(isStripeMoneyId("pi_3QabcDEF123")).toBe(true);
    expect(isStripeMoneyId(" re_1Nabc123 ")).toBe(true);
    // Same pattern as the SQL in owner_resolve_unknown_payment: ^(pi|re|pyr)_[A-Za-z0-9_]+$
    for (const ok of ["pi_1", "pyr_1Nabc", "pi_3Q_secret_like", "re_a"]) expect(isStripeMoneyId(ok), ok).toBe(true);
    for (const bad of ["", "pi_", "ch_123456", "4242", "pi 123456", "pi_abc-def", "seti_123"]) expect(isStripeMoneyId(bad), bad).toBe(false);
  });
  it("falls back to the jobs' own columns", () => {
    const list = unpaidFromJobs([job({ id: "a", balance_status: "due" }), job({ id: "b", balance_status: "paid" }), job({ id: "c", balance_status: "failed" })]);
    expect(list.map((i) => i.jobId)).toEqual(["c", "a"]);
    expect(unpaidSummary([])).toEqual({ count: 0, failed: 0, unknown: 0, total: 0 });
  });
  it("formats the card on file, or nothing", () => {
    expect(cardLabel("visa", "4242")).toBe("Visa •••• 4242");
    expect(cardLabel("amex", "0005")).toBe("American Express •••• 0005");
    expect(cardLabel("cartes_bancaires", "1111")).toBe("Cartes Bancaires •••• 1111");
    expect(cardLabel(null, "4242")).toBe("Card •••• 4242");
    expect(cardLabel("visa", null)).toBeNull();
    expect(cardLabel("visa", "42")).toBeNull();
    expect(cardLabel(undefined, undefined)).toBeNull();
  });
});

describe("payment notifications", () => {
  it("have their own look and a title to fall back on", () => {
    for (const kind of ["payment_failed", "payment_succeeded", "refund_issued", "card_needed"]) {
      expect(kindLook(kind).tone).not.toBe("muted");
      expect(kindTitle(kind, "")).not.toBe("Update");
    }
    expect(kindLook("payment_failed").tone).toBe("bad");
    expect(kindTitle("payment_failed", "Card declined for your clean")).toBe("Card declined for your clean");
    expect(kindTitle("mystery", null)).toBe("Update");
  });
});

describe("unknown outcome, as the customer sees it", () => {
  const owed = { kind: "balance", status: "failed", amount: 122.4 } as const;
  it("a failed row with the database's marker reads Checking, not Failed", () => {
    const row = { kind: "balance" as const, amount: 122.4, status: "failed" as const, failure_message: CHECKING_FAILURE_MESSAGE };
    expect(isChecking(row)).toBe(true);
    expect(statusLabel(row)).toEqual({ text: "Checking", tone: "warn" });
    expect(isChecking({ ...row, failure_message: "Your card was declined." })).toBe(false);
    expect(isChecking({ ...row, status: "succeeded" })).toBe(false);
    const r = buildReceipt([{ kind: "deposit" as const, amount: 122.4, status: "succeeded" as const }, row]);
    expect(r.totalPaid).toBe(122.4);
    expect(r.footLabel).toBe("Paid so far · checking the balance");
  });
  it("shows 'checking' with no retry, a decline with one, and 'charging' only when a retry was really queued", () => {
    const base = { cancelled: false, owed, checking: false, retryQueued: false };
    expect(owedNotice({ ...base, checking: true })).toBe("checking");
    expect(owedNotice({ ...base, checking: true, retryQueued: true })).toBe("checking");
    expect(owedNotice(base)).toBe("failed");
    expect(owedNotice({ ...base, retryQueued: true })).toBe("charging");
    expect(owedNotice({ ...base, owed: { ...owed, status: "due" } })).toBe("charging");
    expect(owedNotice({ ...base, owed: null })).toBe("none");
    expect(owedNotice({ ...base, cancelled: true })).toBe("none");
  });
  it("a plan visit's failed deposit is owed too, in its own words", () => {
    const job = { estimated_price: 180, deposit_amount: 45, deposit_status: "failed", balance_status: null } as never;
    const o = owedOnJob(job)!;
    expect(o).toEqual({ kind: "deposit", status: "failed", amount: 45 });
    expect(owedNotice({ cancelled: false, owed: o, checking: false, retryQueued: false })).toBe("failed");
    expect(owedWords("deposit")).toBe("deposit for this visit");
    expect(owedWords("balance")).toBe("balance");
  });
  it("names whose card a refund went back to", () => {
    expect(refundedLabel("owner")).toBe("Refunded to the customer's card");
    expect(refundedLabel("customer")).toBe("Refunded to your card");
  });
});

describe("update card", () => {
  const refused = mapFailure(409, { code: "payment_incomplete", error: "x" }, "card");
  it("claims a saved card only when the server stored it", () => {
    expect(cardOutcome({ kind: "saved", card: { brand: "visa", last4: "4242" } })).toEqual({ state: "saved", card: { brand: "visa", last4: "4242" } });
    expect(cardOutcome({ kind: "processing" })).toEqual({ state: "confirming" });
    expect(cardOutcome(null)).toEqual({ state: "confirming" });
    expect(cardOutcome(mapFailure(0, null, "card"))).toEqual({ state: "confirming" });
    expect(cardOutcome(refused)).toEqual({ state: "failed", message: CARD_NOT_SAVED });
    expect(cardOutcome(mapFailure(409, { code: "rejected", error: "That card can't be used here." }, "card"))).toEqual({ state: "failed", message: "That card can't be used here." });
  });
  it("retries the charge only on a card the server has", () => {
    expect(mayRetry(cardOutcome({ kind: "saved", card: null }))).toBe(true);
    expect(mayRetry(cardOutcome({ kind: "processing" }))).toBe(false);
    expect(mayRetry(cardOutcome(refused))).toBe(false);
  });
  it("reads a redirect return", () => {
    expect(setupReturn("setup_intent=seti_1Abc&setup_intent_client_secret=s&redirect_status=succeeded")).toEqual({ intentId: "seti_1Abc", failed: false });
    expect(setupReturn("setup_intent=seti_1Abc&redirect_status=failed")).toEqual({ intentId: "seti_1Abc", failed: true });
    expect(setupReturn("payment_intent=pi_1&redirect_status=succeeded")).toBeNull();
    expect(setupReturn("setup_intent=<script>")).toBeNull();
  });
});

describe("address signing", () => {
  const chosen = { address: "1020 Packard St, Ann Arbor, MI", lat: 42.26, lng: -83.73 };
  it("tells a server that doesn't sign apart from an address that no longer matches", () => {
    expect(lookupToken([{ label: chosen.address, lat: 42.26, lng: -83.73, token: "t" }], chosen)).toEqual({ kind: "token", token: "t" });
    expect(lookupToken([{ label: chosen.address, lat: 42.26, lng: -83.73 }], chosen)).toEqual({ kind: "unsigned" });
    expect(lookupToken([{ label: "Somewhere else", lat: 1, lng: 2, token: "t" }], chosen)).toEqual({ kind: "none" });
    expect(lookupToken([], chosen)).toEqual({ kind: "none" });
  });
});

describe("database fix round (deviations 19-23)", () => {
  it("an amount under 50 cents is waived: nothing is charged and the guard expects 0 cents", () => {
    expect(MIN_CHARGE_CENTS).toBe(50);
    expect(chargeCents(0.4)).toBe(0);
    expect(chargeCents(0.49)).toBe(0);
    expect(chargeCents(0.5)).toBe(50);
    expect(chargeCents(122.4)).toBe(12240);
    expect(chargeCents(0)).toBe(0);
    expect(chargeCents(-5)).toBe(0);
  });
  it("'checking' on the job is the unknown outcome: no decline wording, no retry", () => {
    const job = { estimated_price: 244.8, deposit_amount: 122.4, balance_status: "checking" } as never;
    expect(balanceStatus(job)).toBe("checking");
    const owed = owedOnJob(job)!;
    expect(owed).toEqual({ kind: "balance", status: "checking", amount: 122.4 });
    expect(owedNotice({ cancelled: false, owed, checking: false, retryQueued: false })).toBe("checking");
    expect(owedNotice({ cancelled: false, owed, checking: false, retryQueued: true })).toBe("checking");
    expect(owedOnJob({ estimated_price: 180, deposit_amount: 45, deposit_status: "checking" } as never)).toMatchObject({ kind: "deposit", status: "checking" });
  });
  it("the owner's lists read 'checking' as an unknown outcome too", () => {
    const list = unpaidFromOverview([{ job_id: "a", customer_id: "c", kind: "balance", amount: 10, status: "checking" }])!;
    expect(list[0]).toMatchObject({ status: "failed", outcomeUnknown: true });
    expect(unpaidFromJobs([{ id: "a", customer_id: "c", estimated_price: 20, deposit_amount: 10, balance_status: "checking" } as never])[0]).toMatchObject({ outcomeUnknown: true, status: "failed" });
  });
  it("normalises balances of deleted accounts and uncollected fees", () => {
    expect(detachedFromOverview(undefined)).toEqual([]);
    expect(detachedFromOverview([{ task_id: "t1", kind: "balance", amount: "90.00", status: "failed", outcome_unknown: false, last_error: "Card declined", created_at: "2026-11-20T00:00:00Z" }, { task_id: "t2", kind: "deposit_visit", amount: 45, status: "checking" }, { nope: 1 }])).toEqual([
      { taskId: "t1", kind: "balance", amount: 90, outcomeUnknown: false, canWriteOff: true, lastError: "Card declined", createdAt: "2026-11-20T00:00:00Z" },
      { taskId: "t2", kind: "deposit", amount: 45, outcomeUnknown: true, canWriteOff: true, lastError: null, createdAt: null },
    ]);
    // Still with Stripe: it can't be written off yet.
    expect(detachedFromOverview([{ task_id: "t3", kind: "balance", amount: 5, can_write_off: false }])[0].canWriteOff).toBe(false);
    expect(detachedFromOverview([{ task_id: "t4", kind: "balance", amount: 5, can_write_off: true }])[0].canWriteOff).toBe(true);
    expect(STILL_WITH_STRIPE).toBe("This charge is still with Stripe");
    expect(notesByPayment([{ payment_id: "p1", note: " Cash on Friday ", created_at: "x" }, { payment_id: "p2", note: "" }, null])).toEqual({ p1: "Cash on Friday" });
    expect(notesByPayment(undefined)).toEqual({});
    expect(forfeitsFromOverview([{ job_id: "j", customer_id: "c", amount: "45", cancelled_at: "2026-11-21T00:00:00Z", cancel_reason: " Customer no-show " }, {}])).toEqual([
      { jobId: "j", customerId: "c", amount: 45, cancelledAt: "2026-11-21T00:00:00Z", reason: "Customer no-show" },
    ]);
  });
  it("waived and never-collected rows are not money and not failures", () => {
    const waived = { kind: "deposit" as const, amount: 0.4, status: "cancelled" as const, method_label: "Waived (under $0.50)" };
    const fee = { kind: "forfeit" as const, amount: 45, status: "cancelled" as const, method_label: "Not collected" };
    expect(isNotMoney(waived) && isNotMoney(fee)).toBe(true);
    expect(isNotMoney({ status: "cancelled", method_label: "Visa •••• 4242" })).toBe(false);
    expect(statusLabel(waived).text).toBe("Not charged");
    expect(buildReceipt([waived, fee]).totalPaid).toBe(0);
  });
});

describe("card on file at checkout", () => {
  it("defaults to the saved card, lets the customer choose, and drops the option once the server says it can't be used", () => {
    expect(payWith({ hasSavedCard: true, unusable: false, choice: null })).toBe("saved");
    expect(payWith({ hasSavedCard: true, unusable: false, choice: "new" })).toBe("new");
    expect(payWith({ hasSavedCard: true, unusable: false, choice: "saved" })).toBe("saved");
    expect(payWith({ hasSavedCard: false, unusable: false, choice: "saved" })).toBe("new");
    expect(payWith({ hasSavedCard: true, unusable: true, choice: "saved" })).toBe("new");
  });

  it("an unusable saved card is not a spent checkout: same request id, card form on the same screen", () => {
    const f = mapFailure(402, { code: "saved_card_unavailable", error: "Your saved card can't be used for this payment. Enter a card to continue." }, "start");
    expect(f).toEqual({ kind: "error", code: "saved_card", message: MESSAGES.savedCard });
    expect(dropsRequest(f, "start")).toBe(false);
    expect(failureState(f, "start")).toEqual({ phase: "card_error", message: MESSAGES.savedCard });
    expect(fallsBackToForm(f)).toBe(true);
    // From the paying state it lands where the Pay button works again.
    const s = transition(transition(IDLE, { type: "pay" }), { type: "fail", failure: f, stage: "start" });
    expect(canPay(s, { consent: true, elementReady: true })).toBe(true);
  });

  it("a decline of the saved card keeps the request id too, and only card problems fall back to the form", () => {
    const declined = mapFailure(402, { code: "card_error", error: "Your card has insufficient funds." }, "start");
    expect(declined).toEqual({ kind: "error", code: "card", message: "Your card has insufficient funds." });
    expect(dropsRequest(declined, "start")).toBe(false);
    expect(fallsBackToForm(declined)).toBe(true);
    expect(fallsBackToForm(mapFailure(502, { code: "unavailable" }, "start"))).toBe(false);
    expect(fallsBackToForm(mapFailure(409, { code: "CS001" }, "start"))).toBe(false);
    expect(fallsBackToForm(mapFailure(0, null, "start"))).toBe(false);
  });
});
