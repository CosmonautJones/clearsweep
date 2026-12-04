import { describe, expect, it } from "vitest";
import {
  averageStars,
  canRate,
  canSayOnTheWay,
  canTip,
  firstName,
  isReviewLink,
  maxTip,
  onTheWayLine,
  parseTip,
  ratingsFromOverview,
  tipPresets,
} from "./thanks";

const NOW = new Date("2026-12-10T15:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const done = { status: "completed" as const, crew_id: "c1", completed_at: daysAgo(1), tip_amount: 0 };

describe("tips", () => {
  it("caps a tip at the price, at least $100 and at most $500", () => {
    expect(maxTip(40)).toBe(100);
    expect(maxTip(250)).toBe(250);
    expect(maxTip(900)).toBe(500);
  });
  it("offers whole-dollar presets of 15, 20 and 25%, never under $1", () => {
    expect(tipPresets(180)).toEqual([
      { percent: 15, amount: 27 },
      { percent: 20, amount: 36 },
      { percent: 25, amount: 45 },
    ]);
    expect(tipPresets(0).every((t) => t.amount === 1)).toBe(true);
  });
  it("parses a typed tip in dollars, within the limits", () => {
    expect(parseTip("$12.50", 100)).toEqual({ amount: 12.5 });
    expect(parseTip(" 20 ", 100)).toEqual({ amount: 20 });
    expect(parseTip("0.50", 100)).toHaveProperty("error");
    expect(parseTip("101", 100)).toHaveProperty("error");
    expect(parseTip("12.345", 100)).toHaveProperty("error");
    expect(parseTip("abc", 100)).toHaveProperty("error");
  });
  it("is offered on a completed clean with a cleaner, for 14 days, once", () => {
    expect(canTip(done, NOW)).toBe(true);
    expect(canTip({ ...done, completed_at: daysAgo(15) }, NOW)).toBe(false);
    expect(canTip({ ...done, tip_amount: 10 }, NOW)).toBe(false);
    expect(canTip({ ...done, crew_id: null }, NOW)).toBe(false);
    expect(canTip({ ...done, status: "pending_review" }, NOW)).toBe(false);
  });
});

describe("ratings", () => {
  it("opens for 30 days, and a rating can be changed for 14", () => {
    expect(canRate(done, null, NOW)).toBe(true);
    expect(canRate({ ...done, completed_at: daysAgo(31) }, null, NOW)).toBe(false);
    expect(canRate({ ...done, completed_at: daysAgo(20) }, daysAgo(10), NOW)).toBe(true);
    expect(canRate({ ...done, completed_at: daysAgo(20) }, daysAgo(15), NOW)).toBe(false);
  });
  it("averages to one decimal", () => {
    expect(averageStars([])).toBeNull();
    expect(averageStars([5, 4, 4])).toBe(4.3);
  });
  it("reads the owner overview's ratings, and nothing from an older database", () => {
    expect(ratingsFromOverview(undefined)).toBeNull();
    expect(ratingsFromOverview([])).toBeNull();
    const r = ratingsFromOverview({
      average: "4.25",
      count: 8,
      low: [
        { job_id: "j1", customer_id: "u1", crew_id: "c1", rating: 2, comment: "  Missed the bathroom ", created_at: "2026-12-09T10:00:00Z" },
        { job_id: "j2", rating: 3, comment: "   " },
        { rating: 1 },
      ],
    });
    expect(r?.average).toBe(4.3);
    expect(r?.count).toBe(8);
    expect(r?.low).toHaveLength(2);
    expect(r?.low[0].comment).toBe("Missed the bathroom");
    expect(r?.low[1]).toMatchObject({ jobId: "j2", comment: null, customerId: null });
  });
  it("accepts only an https review link (or none)", () => {
    expect(isReviewLink("")).toBe(true);
    expect(isReviewLink(" https://g.page/r/abc/review ")).toBe(true);
    expect(isReviewLink("http://g.page/r/abc")).toBe(false);
    expect(isReviewLink("javascript:alert(1)")).toBe(false);
    expect(isReviewLink("https://a b")).toBe(false);
    expect(isReviewLink(`https://${"a".repeat(300)}`)).toBe(false);
  });
});

describe("on my way", () => {
  const job = { status: "accepted" as const, scheduled_window: "2026-12-10T17:00:00Z" };
  it("is open from 3 h before the window to 3 h after it starts", () => {
    expect(canSayOnTheWay(job, new Date("2026-12-10T13:59:00Z"))).toBe(false);
    expect(canSayOnTheWay(job, new Date("2026-12-10T14:00:00Z"))).toBe(true);
    expect(canSayOnTheWay(job, new Date("2026-12-10T20:00:00Z"))).toBe(true);
    expect(canSayOnTheWay(job, new Date("2026-12-10T20:01:00Z"))).toBe(false);
    expect(canSayOnTheWay({ ...job, status: "in_progress" }, NOW)).toBe(false);
  });
  it("tells the customer who is coming and when", () => {
    const j = { status: "accepted" as const, on_the_way_at: daysAgo(0), eta_at: null };
    expect(onTheWayLine({ ...j, on_the_way_at: null }, "Remy", NOW)).toBeNull();
    expect(onTheWayLine(j, "Remy Cleaner · Spotless Co", NOW)).toBe("Remy is on the way.");
    expect(onTheWayLine({ ...j, eta_at: daysAgo(0.01) }, null, NOW)).toBe("Your cleaner should be arriving now.");
    expect(onTheWayLine({ ...j, eta_at: "2026-12-10T15:20:00Z" }, "Remy", NOW)).toMatch(/^Remy is on the way, arriving about /);
    expect(onTheWayLine({ ...j, status: "in_progress" }, "Remy", NOW)).toBeNull();
  });
  it("uses a first name", () => {
    expect(firstName("Remy Cleaner · Spotless Co")).toBe("Remy");
    expect(firstName("")).toBe("your cleaner");
    expect(firstName(null)).toBe("your cleaner");
  });
});
