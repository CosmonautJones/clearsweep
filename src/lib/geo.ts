/** Great-circle distance in miles. */
export function milesBetween(aLat: number, aLng: number, bLat: number, bLng: number) {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Demo-mode geocoder: no paid API. Known demo addresses resolve exactly;
// anything else lands near Ypsilanti, MI with a stable jitter per address.
const KNOWN: Record<string, [number, number]> = {
  "215 n huron st": [42.2437, -83.6143],
  "1020 packard st": [42.2689, -83.7362],
  "512 washtenaw ave": [42.2508, -83.6301],
  "118 w main st": [42.5295, -83.7802],
  "410 e cross st": [42.2459, -83.6087],
};
export const DEFAULT_CENTER: [number, number] = [42.2459, -83.6200];

export function demoGeocode(address: string): [number, number] {
  const key = address.toLowerCase();
  for (const k of Object.keys(KNOWN)) if (key.includes(k)) return KNOWN[k];
  let h = 0;
  for (let i = 0; i < address.length; i++) h = (h * 31 + address.charCodeAt(i)) | 0;
  const jLat = ((h & 0xff) / 255 - 0.5) * 0.08;
  const jLng = (((h >> 8) & 0xff) / 255 - 0.5) * 0.12;
  return [DEFAULT_CENTER[0] + jLat, DEFAULT_CENTER[1] + jLng];
}
