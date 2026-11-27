import type { BookingType, ServiceTier } from "./types";

// Mirrors public.calc_estimate() in supabase/migrations — keep both in sync.
// The server recomputes the price on booking; this is for the live estimate UI.

export const CREDITS_FOR_FREE_DEEP = 5;
export const CREW_PAYOUT_RATE = 0.75;
export const MAINTENANCE_DISCOUNT = 0.2;

const RATES: Record<ServiceTier, { base: number; perRoom: number; baseMins: number; perRoomMins: number }> = {
  standard: { base: 60, perRoom: 25, baseMins: 30, perRoomMins: 30 },
  deep: { base: 120, perRoom: 45, baseMins: 60, perRoomMins: 50 },
  move_out: { base: 150, perRoom: 55, baseMins: 60, perRoomMins: 60 },
};

export interface Estimate {
  price: number;
  fullPrice: number;
  mins: number;
  discount: number;
  payout: number;
}

/** Tier the server will actually use for a booking type. */
export function effectiveTier(bookingType: BookingType, tier: ServiceTier): ServiceTier {
  if (bookingType === "subscription_deep_baseline") return "deep";
  if (bookingType === "subscription_maintenance") return "standard";
  return tier;
}

export function estimate(
  tier: ServiceTier,
  rooms: number,
  bookingType: BookingType,
  redeemCredits = false,
): Estimate {
  const t = effectiveTier(bookingType, tier);
  const r = RATES[t];
  const n = Math.max(rooms, 1);
  const fullPrice = r.base + r.perRoom * n;
  const mins = r.baseMins + r.perRoomMins * n;
  let price = fullPrice;
  if (bookingType === "subscription_maintenance") price = Math.round(fullPrice * (1 - MAINTENANCE_DISCOUNT) * 100) / 100;
  if (redeemCredits) price = 0;
  return {
    price,
    fullPrice,
    mins,
    discount: fullPrice - price,
    payout: Math.round(fullPrice * (bookingType === "subscription_maintenance" ? 1 - MAINTENANCE_DISCOUNT : 1) * CREW_PAYOUT_RATE * 100) / 100,
  };
}

export const TIER_INFO: Record<ServiceTier, { label: string; blurb: string; checklist: string[] }> = {
  standard: {
    label: "Standard Maintenance",
    blurb: "Keeps a clean home clean.",
    checklist: [
      "Dust reachable surfaces & shelves",
      "Wipe counters, sinks and stovetop",
      "Clean toilets, tubs and mirrors",
      "Vacuum and mop all floors",
      "Empty trash & make beds",
    ],
  },
  deep: {
    label: "Deep Clean",
    blurb: "Top-to-bottom reset. Required to start a subscription.",
    checklist: [
      "Everything in Standard",
      "Baseboards, door frames and switches",
      "Inside microwave & oven exterior degrease",
      "Grout scrub & soap-scum removal",
      "Ceiling fans, vents and light fixtures",
      "Under & behind movable furniture",
    ],
  },
  move_out: {
    label: "Move-In / Move-Out",
    blurb: "Empty-home clean built for deposit checks.",
    checklist: [
      "Everything in Deep Clean",
      "Inside oven, fridge and dishwasher",
      "Inside all cabinets, drawers and closets",
      "Window tracks & sills",
      "Wall spot-cleaning",
    ],
  },
};
