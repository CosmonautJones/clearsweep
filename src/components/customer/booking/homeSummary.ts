export interface HomeSize {
  sqft: number;
  bedrooms: number;
  bathrooms: number;
}

/** "2 bed · 1.5 bath · 1,200 sq ft": the size the customer entered, shown above the price lines. */
export function homeSummary(h: HomeSize): string {
  const beds = Math.round(h.bedrooms);
  return `${beds} bed · ${h.bathrooms} bath · ${Math.round(h.sqft).toLocaleString("en-US")} sq ft`;
}
