/** One address suggestion returned by GET /api/geocode. */
export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
  /** Signed proof of this location for /api/checkout/start (30 minutes). Absent in the demo fallback. */
  token?: string;
}

export const GEOCODE_MIN_CHARS = 3;
export const GEOCODE_MAX_CHARS = 200;
export const GEOCODE_MAX_RESULTS = 5;

/** Trimmed query, or null when it is outside the accepted length. */
export function cleanQuery(raw: string | null | undefined): string | null {
  const q = (raw ?? "").replace(/\s+/g, " ").trim();
  return q.length >= GEOCODE_MIN_CHARS && q.length <= GEOCODE_MAX_CHARS ? q : null;
}
