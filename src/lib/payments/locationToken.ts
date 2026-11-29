// The signed address token from /api/geocode: `base64url(JSON {label, lat, lng, exp}).hmac`.
// The server is the judge; the client only peeks at `exp` to avoid sending one that has clearly lapsed.

/** Expiry in ms since the epoch, or null when the token can't be read (then the server decides). */
export function tokenExpiry(token: string | null | undefined): number | null {
  if (!token) return null;
  try {
    const part = token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "="))) as { exp?: unknown };
    const exp = Number(json.exp);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    // Seconds (JWT style) or milliseconds.
    return exp < 1e12 ? exp * 1000 : exp;
  } catch {
    return null;
  }
}

/** True when the token is missing or will lapse within `marginMs` (default 2 minutes). */
export function tokenNeedsRefresh(token: string | null | undefined, now = Date.now(), marginMs = 120_000): boolean {
  if (!token) return true;
  const exp = tokenExpiry(token);
  return exp != null && exp - now < marginMs;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.00002;

/** From fresh suggestions, the token of the one that is exactly the address already chosen. */
export function matchingToken(
  results: { label: string; lat: number; lng: number; token?: string }[],
  chosen: { address: string; lat: number; lng: number },
): string | null {
  const hit = results.find((r) => r.label.trim() === chosen.address.trim() && near(r.lat, chosen.lat) && near(r.lng, chosen.lng));
  return hit?.token ?? null;
}

export type TokenLookup = { kind: "token"; token: string } | { kind: "unsigned" } | { kind: "none" };

/**
 * `unsigned`: the server found this exact address but doesn't sign locations (its signing secret is
 * missing), so picking again can never help: online booking is still being set up.
 */
export function lookupToken(
  results: { label: string; lat: number; lng: number; token?: string }[],
  chosen: { address: string; lat: number; lng: number },
): TokenLookup {
  const token = matchingToken(results, chosen);
  if (token) return { kind: "token", token };
  const same = results.some((r) => r.label.trim() === chosen.address.trim() && near(r.lat, chosen.lat) && near(r.lng, chosen.lng));
  return same ? { kind: "unsigned" } : { kind: "none" };
}
