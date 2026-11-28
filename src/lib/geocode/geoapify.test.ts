import { describe, expect, it } from "vitest";
import { geoapifyUrl, parseGeoapify } from "./geoapify";
import { RateLimiter } from "./rateLimit";
import { cleanQuery } from "./types";

// Hand-written from Geoapify's documented `format=json` shape (GeocodingJsonResponse).
const fixture = {
  results: [
    {
      datasource: { sourcename: "openstreetmap" },
      country: "United States",
      country_code: "us",
      state: "Michigan",
      state_code: "MI",
      county: "Washtenaw County",
      city: "Ypsilanti",
      postcode: "48198",
      lon: -83.6129,
      lat: 42.2411,
      result_type: "city",
      formatted: "Ypsilanti, MI, United States of America",
      address_line1: "Ypsilanti, MI",
      address_line2: "United States of America",
      rank: { importance: 0.5, confidence: 1, confidence_city_level: 1, match_type: "full_match" },
    },
    {
      country_code: "us",
      street: "East Cross Street",
      city: "Ypsilanti",
      lon: -83.609,
      lat: 42.2461,
      result_type: "street",
      formatted: "East Cross Street, Ypsilanti, MI 48198, United States of America",
      rank: { confidence: 0.6, confidence_street_level: 1, match_type: "match_by_street" },
    },
    {
      country_code: "us",
      housenumber: "410",
      street: "East Cross Street",
      city: "Ypsilanti",
      lon: -83.6087,
      lat: 42.2459,
      result_type: "building",
      formatted: "410 East Cross Street, Ypsilanti, MI 48198, United States of America",
      rank: { confidence: 0.9, confidence_building_level: 0.9, match_type: "full_match" },
    },
    {
      country_code: "us",
      housenumber: "412",
      lon: -83.6085,
      lat: 42.246,
      result_type: "building",
      formatted: "412 East Cross Street, Ypsilanti, MI 48198, United States of America",
      rank: { confidence: 1, match_type: "full_match" },
    },
  ],
  query: { text: "410 e cross", parsed: { housenumber: "410", street: "e cross", expected_type: "building" } },
};

describe("geoapifyUrl", () => {
  it("asks for US addresses near the hub in the json format", () => {
    const url = new URL(geoapifyUrl("410 E Cross St & Co", "k-123"));
    expect(url.origin + url.pathname).toBe("https://api.geoapify.com/v1/geocode/autocomplete");
    expect(url.searchParams.get("text")).toBe("410 E Cross St & Co");
    expect(url.searchParams.get("filter")).toBe("countrycode:us");
    expect(url.searchParams.get("bias")).toBe("proximity:-83.6129,42.2411");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("format")).toBe("json");
    expect(url.searchParams.get("apiKey")).toBe("k-123");
  });
});

describe("parseGeoapify", () => {
  it("maps lon to lng, puts buildings first and drops coarse results", () => {
    expect(parseGeoapify(fixture)).toEqual([
      { label: "412 East Cross Street, Ypsilanti, MI 48198", lat: 42.246, lng: -83.6085 },
      { label: "410 East Cross Street, Ypsilanti, MI 48198", lat: 42.2459, lng: -83.6087 },
      { label: "East Cross Street, Ypsilanti, MI 48198", lat: 42.2461, lng: -83.609 },
    ]);
  });

  it("respects the limit", () => {
    expect(parseGeoapify(fixture, 1)).toHaveLength(1);
  });

  it("skips malformed, out-of-range and duplicate entries", () => {
    const ok = { formatted: "1 Main St, Saline, MI", lat: 42.1, lon: -83.7, result_type: "building" };
    const json = {
      results: [
        null,
        "nope",
        { ...ok, lat: "42.1" },
        { ...ok, lon: undefined },
        { ...ok, lat: 91 },
        { ...ok, formatted: "   " },
        { ...ok, formatted: 7 },
        { ...ok, result_type: undefined },
        ok,
        { ...ok, formatted: "1 MAIN ST, Saline, MI", lat: 42.2 },
      ],
    };
    expect(parseGeoapify(json)).toEqual([{ label: "1 Main St, Saline, MI", lat: 42.1, lng: -83.7 }]);
  });

  it("returns nothing for error bodies and junk", () => {
    expect(parseGeoapify({ statusCode: 401, error: "Unauthorized", message: "Invalid apiKey" })).toEqual([]);
    expect(parseGeoapify({ results: "x" })).toEqual([]);
    expect(parseGeoapify(null)).toEqual([]);
    expect(parseGeoapify("<html>")).toEqual([]);
  });
});

describe("cleanQuery", () => {
  it("trims, collapses whitespace and enforces 3–200 characters", () => {
    expect(cleanQuery("  410   E  Cross ")).toBe("410 E Cross");
    expect(cleanQuery("ab")).toBeNull();
    expect(cleanQuery("   a   ")).toBeNull();
    expect(cleanQuery(null)).toBeNull();
    expect(cleanQuery("x".repeat(200))).toHaveLength(200);
    expect(cleanQuery("x".repeat(201))).toBeNull();
  });
});

describe("RateLimiter", () => {
  it("allows the limit per window, then reports the wait, then resets", () => {
    const rl = new RateLimiter(3, 60_000);
    expect([rl.check("u", 0), rl.check("u", 1000), rl.check("u", 2000)]).toEqual([0, 0, 0]);
    expect(rl.check("u", 30_000)).toBe(30);
    expect(rl.check("other", 30_000)).toBe(0);
    expect(rl.check("u", 60_000)).toBe(0);
  });

  it("stays bounded when many keys arrive", () => {
    const rl = new RateLimiter(1, 60_000, 3);
    for (const k of ["a", "b", "c", "d", "e"]) expect(rl.check(k, 0)).toBe(0);
    // "e" is still tracked, so a second request inside the window is refused.
    expect(rl.check("e", 1)).toBeGreaterThan(0);
  });
});
