"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { opsRpc } from "@/components/ops/rpc";
import { money } from "@/lib/format";
import { opsErrorMessage } from "@/lib/ops";
import { isStripeMoneyId, type Owed } from "@/lib/payments/receipt";

type Choice = "charged" | "not_charged";

/**
 * Owner: a charge whose result never came back. Stripe is the only place that knows, so the owner
 * looks there and says which it was (`owner_resolve_unknown_payment`). A blind retry could charge twice.
 */
export function ResolveUnknownSheet({
  jobId,
  owed,
  open,
  onClose,
  onDone,
}: {
  jobId: string;
  owed: Owed | null;
  open: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [stripeId, setStripeId] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setChoice(null);
    setStripeId("");
    setTouched(false);
    setError(null);
  }, [open]);

  const amount = owed ? money(owed.amount) : "the amount";
  const id = stripeId.trim();
  const idError = choice === "charged" && !isStripeMoneyId(id) ? "Enter the payment id from Stripe. It starts with pi_ or re_." : null;
  const problem = !choice ? "Choose what Stripe shows." : idError;

  const save = async () => {
    setTouched(true);
    if (problem || busy || !choice) return;
    setBusy(true);
    setError(null);
    const { error: e } = await opsRpc("owner_resolve_unknown_payment", {
      p_job_id: jobId,
      p_charged: choice === "charged",
      p_stripe_id: choice === "charged" ? id : null,
    });
    setBusy(false);
    if (e) return setError(opsErrorMessage(e));
    onDone(choice === "charged" ? "Recorded as paid. The card won't be charged again." : "A new charge is queued. You'll get a notification with the result.");
  };

  const option = (value: Choice, title: string, sub: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={choice === value}
      onClick={() => setChoice(value)}
      className={clsx(
        "flex min-h-14 w-full items-start gap-3 rounded-2xl border-2 px-3 py-2.5 text-left",
        choice === value ? "border-ink bg-surface-2" : "border-line bg-white",
      )}
    >
      <span aria-hidden className={clsx("mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2", choice === value ? "border-ink" : "border-ink-3")}>
        {choice === value && <span className="h-2.5 w-2.5 rounded-full bg-ink" />}
      </span>
      <span className="min-w-0">
        <span className="block text-[15px] font-bold leading-tight text-ink">{title}</span>
        <span className="mt-0.5 block text-xs leading-snug text-ink-3">{sub}</span>
      </span>
    </button>
  );

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title="Check this payment in Stripe"
      footer={
        <div className="flex gap-2">
          <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" disabled={busy} onClick={onClose}>
            Not now
          </Button>
          <Button size="lg" className="min-w-0 flex-1 px-4 leading-tight" loading={busy} onClick={save}>
            {choice === "not_charged" ? "Charge again" : "Save"}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-[15px] text-ink-2">
        <p>
          We tried to charge <b className="text-ink">{amount}</b> and never heard whether it went through. Open the customer&apos;s payments in
          your Stripe dashboard, then tell us what you see. Retrying without checking could charge them twice.
        </p>
        <div role="radiogroup" aria-label="What does Stripe show?" className="space-y-2">
          {option("charged", "It was charged", `Stripe shows a successful ${amount} payment`)}
          {option("not_charged", "It was not charged, try again", "Stripe shows nothing, or a failed payment")}
        </div>
        {choice === "charged" && (
          <div>
            <label htmlFor="stripe-payment-id" className="mb-1.5 block text-sm font-bold text-ink">
              Payment id from Stripe
            </label>
            <input
              id="stripe-payment-id"
              value={stripeId}
              disabled={busy}
              onChange={(e) => setStripeId(e.target.value)}
              placeholder="pi_3Q…"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={touched && idError ? true : undefined}
              className="h-12 w-full rounded-xl border border-line bg-white px-3 font-mono text-sm text-ink outline-none focus:border-brand disabled:bg-surface-2"
            />
            <p className="mt-1 text-xs text-ink-3">On the payment&apos;s page in Stripe, copy the id that starts with pi_.</p>
          </div>
        )}
        {touched && problem && (
          <p role="alert" className="text-sm font-semibold text-danger">
            {problem}
          </p>
        )}
        <ErrorNote>{error}</ErrorNote>
      </div>
    </Sheet>
  );
}
