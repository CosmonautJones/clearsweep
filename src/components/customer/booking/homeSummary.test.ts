import { describe, expect, it } from "vitest";
import { homeSummary } from "./homeSummary";

describe("homeSummary", () => {
  it("shows the size the customer entered", () => {
    expect(homeSummary({ sqft: 1200, bedrooms: 2, bathrooms: 1 })).toBe("2 bed · 1 bath · 1,200 sq ft");
    expect(homeSummary({ sqft: 2450.4, bedrooms: 3, bathrooms: 1.5 })).toBe("3 bed · 1.5 bath · 2,450 sq ft");
  });
});
