import { GEOCODE_MAX_RESULTS, type GeocodeResult } from "./types";

const ENDPOINT = "https://api.geoapify.com/v1/geocode/autocomplete";
/** Ypsilanti, MI as lon,lat: results near BrightClean's hub rank first. */
const BIAS = "proximity:-83.6129,42.2411";

/** Request URL for Geoapify address autocomplete. The key only ever lives in this server-side URL. */
export function geoapifyUrl(query: string, apiKey: string): string {
  const p = new URLSearchParams({
    text: query,
    filter: "countrycode:us",
    bias: BIAS,
    limit: String(GEOCODE_MAX_RESULTS),
    format: "json",
    apiKey,
  });
  return `${ENDPOINT}?${p.toString()}`;
}

// A cleaner has to find the door, so only results that name a street or a building are offered.
const PRECISION: Record<string, number> = { building: 0, amenity: 0, street: 1 };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function labelOf(formatted: string): string {
  return formatted
    .replace(/,\s*United States(?: of America)?\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Map a Geoapify `format=json` body (`{results: [{formatted, lat, lon, result_type, rank: {confidence}}]}`)
 * to our suggestions. Building-level results come before street-level ones; anything coarser
 * (city, postcode, county…) is dropped. Malformed entries are skipped, never thrown on.
 */
export function parseGeoapify(json: unknown, limit = GEOCODE_MAX_RESULTS): GeocodeResult[] {
  if (!isRecord(json) || !Array.isArray(json.results)) return [];
  const rows: { result: GeocodeResult; precision: number; confidence: number; index: number }[] = [];
  const seen = new Set<string>();
  json.results.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const lat = finite(raw.lat);
    const lng = finite(raw.lon);
    if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    if (typeof raw.formatted !== "string") return;
    const label = labelOf(raw.formatted).slice(0, 200);
    if (!label) return;
    const precision = typeof raw.result_type === "string" ? PRECISION[raw.result_type] : undefined;
    if (precision === undefined) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const confidence = isRecord(raw.rank) ? (finite(raw.rank.confidence) ?? 0) : 0;
    rows.push({ result: { label, lat, lng }, precision, confidence, index });
  });
  return rows
    .sort((a, b) => a.precision - b.precision || b.confidence - a.confidence || a.index - b.index)
    .slice(0, Math.max(0, limit))
    .map((r) => r.result);
}
