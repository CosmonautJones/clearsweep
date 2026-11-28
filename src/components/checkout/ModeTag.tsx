"use client";

import { isStripeTestKey, type PaymentsMode } from "@/lib/payments/mode";
import { STRIPE_PUBLISHABLE_KEY } from "@/lib/payments/usePaymentsMode";

/** Simulated payments only. */
export function TestBadge() {
  return (
    <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-amber-800">
      Test mode
    </span>
  );
}

/** Stripe with a `pk_test_` key: testers can see that no real money moves. */
export function StripeTestTag() {
  if (!isStripeTestKey(STRIPE_PUBLISHABLE_KEY)) return null;
  return (
    <span className="whitespace-nowrap rounded-md bg-violet-100 px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-violet-800">
      Stripe test mode
    </span>
  );
}

/** The right tag for the payment flow in use; nothing with a live key, or while the mode is unknown. */
export function PaymentsTag({ mode }: { mode: PaymentsMode | null }) {
  if (mode === "simulated") return <TestBadge />;
  if (mode === "stripe") return <StripeTestTag />;
  return null;
}
