import { describe, expect, it } from "vitest";
import { effectiveTier, estimate } from "@/lib/pricing";

// Parity with public.calc_estimate() / book_job() in supabase/migrations/0001_init.sql.
describe("estimate", () => {
  it("prices a 3-room pay-per-clean Deep Clean", () => {
    const e = estimate("deep", 3, "pay_per_clean");
    expect(e.price).toBe(255);
    expect(e.mins).toBe(210);
  });

  it("prices a 4-room Move-In/Out clean", () => {
    expect(estimate("move_out", 4, "pay_per_clean").price).toBe(370);
  });

  it("applies the 20% maintenance discount on Standard tier", () => {
    const e = estimate("standard", 2, "subscription_maintenance");
    expect(e.price).toBe(88);
    expect(e.mins).toBe(90);
  });

  it("makes a credit-redeemed Deep Clean free", () => {
    expect(estimate("deep", 3, "pay_per_clean", true).price).toBe(0);
  });
});

describe("effectiveTier", () => {
  it("forces a baseline booking to Deep Clean", () => {
    expect(effectiveTier("subscription_deep_baseline", "standard")).toBe("deep");
  });
});
