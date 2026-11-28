import { createHmac, timingSafeEqual } from "node:crypto";

/** How long a picked address stays bookable. */
export const LOCATION_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TOKEN_CHARS = 2048;

export interface SignedLocation {
  label: string;
  lat: number;
  lng: number;
}

const round5 = (n: number) => Math.round(n * 1e5) / 1e5;
const mac = (payload: string, secret: string) => createHmac("sha256", secret).update(payload, "utf8").digest();

/**
 * `base64url({label, lat, lng, exp}).base64url(HMAC-SHA256)` — proof that this address and these
 * coordinates (5 decimals, about a metre) came from our geocoder. `exp` is in seconds.
 */
export function signLocation(loc: SignedLocation, secret: string, now = Date.now()): string {
  const payload = Buffer.from(
    JSON.stringify({ label: loc.label, lat: round5(loc.lat), lng: round5(loc.lng), exp: Math.floor((now + LOCATION_TOKEN_TTL_MS) / 1000) }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${mac(payload, secret).toString("base64url")}`;
}

/** The signed location, or null when the token is malformed, forged, altered or expired. */
export function verifyLocation(token: unknown, secret: string, now = Date.now()): SignedLocation | null {
  if (typeof token !== "string" || !secret || token.length > MAX_TOKEN_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
  const given = Buffer.from(parts[1], "base64url");
  const expected = mac(parts[0], secret);
  // Lengths are public (always 32 bytes for a real token); the comparison itself is constant-time.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const { label, lat, lng, exp } = data as Record<string, unknown>;
  if (typeof label !== "string" || !label || label.length > 200) return null;
  if (typeof lat !== "number" || !Number.isFinite(lat) || Math.abs(lat) > 90) return null;
  if (typeof lng !== "number" || !Number.isFinite(lng) || Math.abs(lng) > 180) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp * 1000 <= now) return null;
  return { label, lat, lng };
}
