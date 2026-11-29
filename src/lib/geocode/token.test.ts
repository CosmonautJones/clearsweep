import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LOCATION_TOKEN_TTL_MS, signLocation, verifyLocation } from "./token";

const SECRET = "signing-secret";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const PLACE = { label: "410 East Cross Street, Ypsilanti, MI 48198", lat: 42.245912345, lng: -83.608798765 };

describe("location tokens", () => {
  it("round-trips the label with coordinates rounded to 5 decimals", () => {
    const token = signLocation(PLACE, SECRET, NOW);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(verifyLocation(token, SECRET, NOW)).toEqual({ label: PLACE.label, lat: 42.24591, lng: -83.6088 });
    expect(token).not.toContain(SECRET);
  });

  it("is HMAC-SHA256 over the payload part, base64url", () => {
    const [payload, mac] = signLocation(PLACE, SECRET, NOW).split(".");
    expect(mac).toBe(createHmac("sha256", SECRET).update(payload).digest("base64url"));
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({ label: PLACE.label, lat: 42.24591, lng: -83.6088, exp: (NOW + LOCATION_TOKEN_TTL_MS) / 1000 });
  });

  it("expires after 30 minutes", () => {
    const token = signLocation(PLACE, SECRET, NOW);
    expect(verifyLocation(token, SECRET, NOW + 30 * 60_000 - 1000)).not.toBeNull();
    expect(verifyLocation(token, SECRET, NOW + 30 * 60_000)).toBeNull();
  });

  it("rejects another secret, any altered byte and re-signed payloads without the secret", () => {
    const token = signLocation(PLACE, SECRET, NOW);
    expect(verifyLocation(token, "other", NOW)).toBeNull();
    expect(verifyLocation(token, "", NOW)).toBeNull();
    const [payload, mac] = token.split(".");
    for (let i = 0; i < payload.length; i += 7) {
      const flipped = payload.slice(0, i) + (payload[i] === "A" ? "B" : "A") + payload.slice(i + 1);
      expect(verifyLocation(`${flipped}.${mac}`, SECRET, NOW)).toBeNull();
    }
    const forged = Buffer.from(JSON.stringify({ label: "1 Faraway Rd", lat: 1, lng: 1, exp: NOW / 1000 + 600 })).toString("base64url");
    expect(verifyLocation(`${forged}.${mac}`, SECRET, NOW)).toBeNull();
    expect(verifyLocation(`${forged}.${createHmac("sha256", "guess").update(forged).digest("base64url")}`, SECRET, NOW)).toBeNull();
  });

  it("rejects malformed input without throwing", () => {
    for (const bad of [null, undefined, 5, {}, "", ".", "a.b.c", "a", "!!.??", "x".repeat(5000), `${"a".repeat(10)}.${"b".repeat(43)}`]) expect(verifyLocation(bad, SECRET, NOW)).toBeNull();
  });

  it("rejects correctly signed payloads with impossible contents", () => {
    const sign = (data: unknown) => {
      const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
      return `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
    };
    const exp = NOW / 1000 + 600;
    expect(verifyLocation(sign({ label: "ok", lat: 1, lng: 1, exp }), SECRET, NOW)).not.toBeNull();
    for (const data of [{ label: "", lat: 1, lng: 1, exp }, { label: "ok", lat: 91, lng: 1, exp }, { label: "ok", lat: "1", lng: 1, exp }, { label: "ok", lat: 1, lng: 181, exp }, { label: "ok", lat: 1, lng: 1 }, [1], "x", null])
      expect(verifyLocation(sign(data), SECRET, NOW)).toBeNull();
  });
});
