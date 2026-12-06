// Imported only by the lazily loaded Stripe components: nothing here reaches a simulated-mode page.
import { loadStripe } from "@stripe/stripe-js/pure";
import type { Appearance, Stripe, StripePaymentElementOptions } from "@stripe/stripe-js";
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
const BASE_VARIABLES: Appearance["variables"] = { borderRadius: "12px", fontFamily: "Inter, system-ui, sans-serif", fontSizeBase: "16px", spacingUnit: "4px" };
export const APPEARANCE: Appearance = { theme: "stripe", variables: BASE_VARIABLES };
/** Stripe's own dark card form, tuned to the app's dark greys (globals.css html.dark). */
export const APPEARANCE_DARK: Appearance = {
  theme: "night",
  variables: { ...BASE_VARIABLES, colorBackground: "#1d2027", colorText: "#eceef1", colorTextSecondary: "#959aa4", colorDanger: "#f04438" },
};
/** The card form's look for the current light/dark mode. Elements can't change it after mounting, so callers key on it. */
export function stripeAppearance(dark: boolean): Appearance {
  return dark ? APPEARANCE_DARK : APPEARANCE;
}

export const STRIPE_LOAD_ERROR = "The secure card form couldn't load. Check your connection and try again.";

/**
 * The server creates every intent with `allowed_payment_method_types: ["card"]`; Elements made
 * without a client secret must say the same (the option in @stripe/stripe-js 10 is
 * `allowedPaymentMethodTypes`; there is no `paymentMethodTypes` on deferred-mode options).
 */
export const CARD_ONLY: string[] = ["card"];

/**
 * Options of every Payment Element in the app. `allowedPaymentMethodTypes: ["card"]` alone is not
 * card-only: in a card integration Link is part of `card` (Stripe: "To include Link in a card
 * integration, pass `card` in `allowed_payment_method_types`"), and with Link come its "Bank" tab
 * (Instant Bank Payments, with Stripe's cash-back badge) and the "checkout with Link" sign-up —
 * whenever Link is switched on for the Stripe account, which it is by default. The Payment Element
 * has no payment-method-type switch for that; what it has is `wallets`, the documented way to hide
 * Link, Apple Pay and Google Pay ("set its property in `wallets` to `never`").
 * The account-side switch is described in scripts/stripe-testmode.md §2a.
 */
export const PAYMENT_ELEMENT_OPTIONS: StripePaymentElementOptions = {
  layout: "tabs",
  wallets: { applePay: "never", googlePay: "never", link: "never" },
};
