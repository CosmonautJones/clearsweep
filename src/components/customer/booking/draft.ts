import * as z from "zod/mini";

const schema = z.object({
  type: z.enum(["baseline_deep", "one_time", "subscription_maintenance", "credit_deep"]),
  tier: z.enum(["standard", "deep", "move_out"]),
  plan: z.nullable(z.enum(["essential", "plus", "premium"])),
  home: z.object({
    address: z.string(),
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
  day: z.nullable(z.string()),
  win: z.nullable(z.enum(["morning", "midday", "afternoon", "evening"])),
  step: z.int().check(z.minimum(0), z.maximum(3)),
  request: z.nullable(z.uuid()),
});
export type BookingDraft = z.infer<typeof schema>;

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
