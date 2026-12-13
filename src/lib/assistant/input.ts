import { z } from "zod";
import { CONDITIONS, FLOORING, SERVICES, WINDOW_KEYS } from "./constants";

/**
 * 1.10.0: what an AI assistant may send to the booking door. Strict: unknown fields are refused, so a
 * typo never silently prices the wrong home. No field takes an address, a name, an email or a phone:
 * the door never learns who or where the customer is (they add that themselves in the app).
 */

export { CONDITIONS, FLOORING, SERVICES, WINDOW_KEYS, type AssistService } from "./constants";

/** A calendar date in the service time zone (America/Detroit), YYYY-MM-DD. */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const homeSchema = z.strictObject({
  sqft: z.number().int().min(300).max(25000),
  bedrooms: z.number().int().min(0).max(25),
  bathrooms: z.number().min(0).max(25).multipleOf(0.5),
  flooring: z.array(z.enum(FLOORING)).max(5).default([]),
  condition: z.enum(CONDITIONS).default("moderate"),
});
export type AssistHome = z.infer<typeof homeSchema>;

export const slotSchema = z.strictObject({
  date: isoDate,
  window: z.enum(WINDOW_KEYS),
});
export type AssistSlot = z.infer<typeof slotSchema>;

export const quoteSchema = z.strictObject({
  service: z.enum(SERVICES),
  home: homeSchema,
  slot: slotSchema.optional(),
});
export type QuoteRequest = z.infer<typeof quoteSchema>;

export const bookingRequestSchema = z.strictObject({
  service: z.enum(SERVICES),
  home: homeSchema,
  slot: slotSchema,
});
export type BookingRequest = z.infer<typeof bookingRequestSchema>;

export const availabilitySchema = z.strictObject({
  from: isoDate.optional(),
  days: z.coerce.number().int().min(1).max(14).default(7),
});
export type AvailabilityRequest = z.infer<typeof availabilitySchema>;

/** A short, readable list of what was wrong, for the assistant to fix and retry. Never echoes values. */
export function problems(error: z.ZodError): string[] {
  return error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
}
