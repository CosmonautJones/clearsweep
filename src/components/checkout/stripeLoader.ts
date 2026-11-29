// Imported only by the lazily loaded Stripe components: nothing here reaches a simulated-mode page.
import { loadStripe } from "@stripe/stripe-js/pure";
import type { Appearance, Stripe } from "@stripe/stripe-js";
import { cleanKey } from "@/lib/payments/mode";
import { STRIPE_PUBLISHABLE_KEY } from "@/lib/payments/usePaymentsMode";

let promise: Promise<Stripe | null> | null = null;

/** Stripe.js, fetched from js.stripe.com on first use. A failed load is retried on the next call. */
export function getStripe(): Promise<Stripe | null> {
  const key = cleanKey(STRIPE_PUBLISHABLE_KEY);
  if (!key) return Promise.resolve(null);
  promise ??= loadStripe(key).catch((e) => {
    promise = null;
    throw e;
  });
  return promise;
}

// 16px base: iOS Safari zooms the page when a focused field's text is smaller.
export const APPEARANCE: Appearance = {
  theme: "stripe",
  variables: { borderRadius: "12px", fontFamily: "Inter, system-ui, sans-serif", fontSizeBase: "16px", spacingUnit: "4px" },
};

export const STRIPE_LOAD_ERROR = "The secure card form couldn't load. Check your connection and try again.";

/**
 * The server creates every intent with `allowed_payment_method_types: ["card"]`; Elements made
 * without a client secret must say the same (the option in @stripe/stripe-js 10 is
 * `allowedPaymentMethodTypes`; there is no `paymentMethodTypes` on deferred-mode options).
 */
export const CARD_ONLY: string[] = ["card"];
