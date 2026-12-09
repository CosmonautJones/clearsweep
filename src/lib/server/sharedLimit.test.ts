import { describe, expect, it, vi } from "vitest";
import { RateLimiter } from "@/lib/geocode/rateLimit";
import { sharedLimit } from "./sharedLimit";

describe("sharedLimit", () => {
  it("uses the database answer when it has one", async () => {
    const take = vi.fn().mockResolvedValue(42);
    const mem = new RateLimiter(1, 1000);
    expect(await sharedLimit(take, "geo:day:u1", 200, 86400, mem)).toBe(42);
    expect(take).toHaveBeenCalledWith("geo:day:u1", 200, 86400);
    expect(mem.check("geo:day:u1")).toBe(0); // the memory count was not touched
  });
  it("falls back to memory when the database fails or isn't set up", async () => {
    const mem = new RateLimiter(1, 60_000);
    expect(await sharedLimit(vi.fn().mockRejectedValue(new Error("down")), "k", 1, 60, mem)).toBe(0);
    expect(await sharedLimit(null, "k", 1, 60, mem)).toBeGreaterThan(0);
    expect(await sharedLimit(vi.fn().mockResolvedValue(Number.NaN), "j", 1, 60, mem)).toBe(0);
  });
});
