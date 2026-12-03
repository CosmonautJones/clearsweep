import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({
  supabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: "tok" } } }) } }),
}));

import { completeCheckout, removeCard, startCheckout } from "./client";

const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
const booking = {} as never;
afterEach(() => vi.unstubAllGlobals());

describe("202 means still settling, never a failure", () => {
  it("complete: 202 is `processing` with the server's delay", async () => {
    answer(202, { status: "processing", retry_after_ms: 2000 });
    expect(await completeCheckout("r1")).toEqual({ kind: "processing", retryAfterMs: 2000 });
  });
  it("complete: 202 with an empty body is still `processing`", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 202 })));
    expect(await completeCheckout("r1")).toEqual({ kind: "processing", retryAfterMs: null });
  });
  it("start: 202 is `processing` (an earlier payment for this request is settling), not an intent and not an error", async () => {
    answer(202, { status: "processing", retry_after_ms: 1000 });
    expect(await startCheckout({ requestId: "r1", booking, locationToken: "t" })).toEqual({ kind: "processing" });
  });
  it("complete: 409 CS001 with `refunded` reaches the mapper with the money intact", async () => {
    answer(409, { code: "CS001", error: "Your quote changed.", refunded: false, reason: "This payment was replaced by a newer one." });
    expect(await completeCheckout("r1")).toMatchObject({ kind: "error", code: "quote_changed", money: "refunding", reason: "This payment was replaced by a newer one.", spent: true });
  });
  it("sends the bearer token and the request id", async () => {
    answer(200, { job_id: "j1" });
    expect(await completeCheckout("r1")).toEqual({ kind: "booked", jobId: "j1" });
    const [url, init] = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe("/api/checkout/complete");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(String(init.body))).toEqual({ request_id: "r1" });
  });
});

describe("card on file", () => {
  const sent = () => JSON.parse(String((fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body)) as Record<string, unknown>;
  const pending = { client_secret: "pi_1_secret_x", intent_type: "payment", deposit: 45, deposit_cents: 4500, quote: {} };

  it("sends only the choice, never anything about the card", async () => {
    answer(200, { job_id: "j1" });
    expect(await startCheckout({ requestId: "r1", booking, locationToken: "t", useSavedCard: true })).toEqual({ kind: "booked", jobId: "j1" });
    expect(sent()).toEqual({ request_id: "r1", booking: {}, location_token: "t", consent: true, use_saved_card: true });
  });
  it("a typed-card checkout does not mention it", async () => {
    answer(200, pending);
    expect(await startCheckout({ requestId: "r1", booking, locationToken: "t" })).toMatchObject({ kind: "intent", authenticate: false });
    expect(sent()).not.toHaveProperty("use_saved_card");
  });
  it("knows when the bank wants the saved card approved", async () => {
    answer(200, { ...pending, next_action: "authenticate", saved_card: { brand: "visa", last4: "4242" } });
    expect(await startCheckout({ requestId: "r1", booking, locationToken: "t", useSavedCard: true })).toMatchObject({ kind: "intent", clientSecret: "pi_1_secret_x", authenticate: true });
  });
  it("remove: yes only on the server's word; a refusal keeps the database's sentence", async () => {
    answer(200, { removed: true });
    expect(await removeCard()).toEqual({ kind: "removed" });
    expect(sent()).toEqual({ remove: true });
    answer(200, {});
    expect(await removeCard()).toMatchObject({ kind: "error" });
    answer(409, { code: "rejected", error: "Pause your plan before removing your card." });
    expect(await removeCard()).toMatchObject({ kind: "error", message: "Pause your plan before removing your card." });
    answer(502, { code: "unavailable", error: "We couldn't reach the payment provider. Try again." });
    expect(await removeCard()).toMatchObject({ kind: "error", code: "temporary" });
  });
});
