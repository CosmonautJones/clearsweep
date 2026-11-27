import { describe, expect, it } from "vitest";
import { demoGeocode, milesBetween } from "./geo";

describe("geo", () => {
  it("measures Ypsilanti hub → Brighton at ~21 mi (matches server miles_between)", () => {
    expect(milesBetween(42.2459, -83.6087, 42.5295, -83.7802)).toBeCloseTo(21.5, 0);
  });
  it("geocodes known demo addresses exactly", () => {
    expect(demoGeocode("215 N Huron St, Ypsilanti, MI")).toEqual([42.2437, -83.6143]);
  });
});
