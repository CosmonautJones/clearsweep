import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({
  supabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: "tok" } } }) } }),
}));

import { completeCheckout, startCheckout } from "./client";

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
