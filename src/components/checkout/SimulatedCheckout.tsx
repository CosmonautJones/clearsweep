"use client";
// STUB — owned by the shared agent.
export interface CheckoutLine { label: string; amount: number; muted?: boolean }
/** Test-mode payment sheet. Prefilled test card 4242…; calls onConfirm(cardLast4) and shows a processing → authorized animation. */
export function SimulatedCheckout(_props: {
  open: boolean;
  onClose: () => void;
  lines: CheckoutLine[];
  total: number;
  confirmLabel?: string;
  onConfirm: (cardLast4: string) => Promise<void>;
}) {
  return null;
}
/** Receipt list for a job (payments table, live). */
export function PaymentHistory(_props: { jobId: string }) {
  return null;
}
