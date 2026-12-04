// Which payment flow the app shows. Pure: the hook in usePaymentsMode.ts feeds it.
import type { AppMode } from "@/lib/mode";

/** `unavailable`: the database expects Stripe but this build has no publishable key. */
export type PaymentsMode = "simulated" | "stripe" | "unavailable";

export function resolvePaymentsMode(input: { appMode: AppMode; dbMode: unknown; publishableKey: string | null | undefined }): PaymentsMode {
  // The public demo never takes real cards, whatever its database row says.
  if (input.appMode !== "live") return "simulated";
  if (input.dbMode !== "stripe") return "simulated";
  return cleanKey(input.publishableKey) ? "stripe" : "unavailable";
}

/** A usable publishable key, or null. Secret keys are never accepted here. */
export function cleanKey(key: string | null | undefined): string | null {
  const k = (key ?? "").trim();
  return /^pk_(test|live)_\w+$/.test(k) ? k : null;
}

/** True for a `pk_test_…` key: no real money moves, and testers are told so. */
export const isStripeTestKey = (key: string | null | undefined) => (cleanKey(key) ?? "").startsWith("pk_test_");

type Err = { code?: unknown; message?: unknown };
/** The read failed only because the phase 3 migration hasn't added the column / table yet. */
export function isMissingColumn(error: unknown): boolean {
  const { code, message } = (error && typeof error === "object" ? error : {}) as Err;
  return (
    code === "42703" || // undefined_column
    code === "PGRST204" || // column not in the schema cache
    code === "PGRST205" ||
    code === "42P01" ||
    /column .* does not exist|could not find the .* column/i.test(String(message ?? ""))
  );
}

export const BEING_SET_UP = "Online booking is being set up";
export const PICK_ADDRESS_AGAIN = "Choose your address from the suggestions again";
// 0.8: the late-cancellation fee is charged only on consent given after migration 22 was applied
// (private.terms.fee_terms_since), so this wording must be live before that migration is.
export const CONSENT_TEXT =
  "I authorise BrightClean to charge this card for the balance when I approve the clean, the deposit for my scheduled plan visits, any tip I choose to add, and the late-cancellation fee shown at booking if I cancel too close to a clean.";
