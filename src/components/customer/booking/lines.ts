import { TIER_INFO, estimate, effectiveTier, MAINTENANCE_DISCOUNT } from "@/lib/pricing";
import type { BookingType, ServiceTier } from "@/lib/types";
import type { CheckoutLine } from "@/components/checkout/SimulatedCheckout";

/** Base + per-room rate for a tier, derived from estimate() so it can't drift from pricing.ts. */
export function tierRates(tier: ServiceTier) {
  const one = estimate(tier, 1, "pay_per_clean");
  const two = estimate(tier, 2, "pay_per_clean");
  const perRoom = two.fullPrice - one.fullPrice;
  const perRoomMins = two.mins - one.mins;
  return { base: one.fullPrice - perRoom, perRoom, baseMins: one.mins - perRoomMins, perRoomMins };
}

export interface Quote {
  tier: ServiceTier;
  price: number;
  fullPrice: number;
  mins: number;
  payout: number;
  lines: CheckoutLine[];
}

/** Transparent line-item quote, mirroring what book_job charges server-side. */
export function buildQuote(bookingType: BookingType, chosenTier: ServiceTier, rooms: number, redeem: boolean): Quote {
  const tier = effectiveTier(bookingType, redeem ? "deep" : chosenTier);
  const n = Math.max(rooms, 1);
  const est = estimate(tier, n, bookingType, redeem);
  const r = tierRates(tier);
  const lines: CheckoutLine[] = [
    { label: `${TIER_INFO[tier].label} · base`, amount: r.base },
    { label: `${n} room${n === 1 ? "" : "s"} × $${r.perRoom}`, amount: r.perRoom * n },
  ];
  if (bookingType === "subscription_maintenance") {
    lines.push({
      label: `Subscription maintenance −${Math.round(MAINTENANCE_DISCOUNT * 100)}%`,
      amount: -Math.round((est.fullPrice - estimate(tier, n, bookingType).price) * 100) / 100,
      muted: true,
    });
  }
  if (redeem) {
    lines.push({ label: "5 Clean Credits redeemed", amount: -est.fullPrice, muted: true });
  }
  return { tier, price: est.price, fullPrice: est.fullPrice, mins: est.mins, payout: est.payout, lines };
}
