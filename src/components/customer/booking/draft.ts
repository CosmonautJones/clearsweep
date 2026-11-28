import * as z from "zod/mini";

const schema = z.object({
  type: z.enum(["baseline_deep", "one_time", "subscription_maintenance", "credit_deep"]),
  tier: z.enum(["standard", "deep", "move_out"]),
  plan: z.nullable(z.enum(["essential", "plus", "premium"])),
  home: z.object({
    address: z.string(),
    // Coordinates of the address once located; absent or null while it still has to be picked.
    lat: z.optional(z.nullable(z.number().check(z.gte(-90), z.lte(90)))),
    lng: z.optional(z.nullable(z.number().check(z.gte(-180), z.lte(180)))),
    // The server's signature over the picked address (Stripe mode sends it at checkout). Optional: older drafts and the demo have none.
    location_token: z.optional(z.nullable(z.string().check(z.maxLength(4000)))),
    sqft: z.number().check(z.positive()),
    bedrooms: z.number().check(z.nonnegative()),
    bathrooms: z.number().check(z.nonnegative()),
    flooring: z.array(z.enum(["hardwood", "vinyl", "carpet", "tile", "stone"])),
    condition: z.enum(["light", "moderate", "heavy"]),
  }),
  rooms: z.array(z.object({
    key: z.string(),
    room_name: z.string(),
    room_type: z.enum(["kitchen", "bathroom", "bedroom", "living", "other"]),
    customer_note: z.string(),
    customer_photo_url: z.nullable(z.string()),
    details: z.record(z.string(), z.string()),
  })).check(z.maxLength(20)),
  notes: z.string(),
  // Entry instructions (door code, lockbox, pets). Optional so drafts saved before v0.4 still load.
  entry: z.optional(z.string().check(z.maxLength(1000))),
  day: z.nullable(z.string()),
  win: z.nullable(z.enum(["morning", "midday", "afternoon", "evening"])),
  step: z.int().check(z.minimum(0), z.maximum(3)),
  request: z.nullable(z.uuid()),
});
export type BookingDraft = z.infer<typeof schema>;

export const draftPrefix = "clearsweep:booking:v1:";

export function clearDemoDrafts() {
  // UUIDs of customer personas reset by reset_demo(). Other accounts keep their drafts.
  const ids = [
    "11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555",
    "77777777-7777-4777-8777-777777777777",
  ];
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (ids.some(id => key.startsWith(`${draftPrefix}${id}:`))) sessionStorage.removeItem(key);
    }
  } catch {
    // A restricted browser may have no accessible session storage.
  }
}

export function readDraft(key: string): BookingDraft | null {
  try {
    const result = schema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null"));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function saveDraft(key: string, draft: BookingDraft | null) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // Booking still works in browsers with unavailable or full session storage.
  }
}
