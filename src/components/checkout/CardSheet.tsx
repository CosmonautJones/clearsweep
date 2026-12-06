"use client";

// Loaded on demand (see lazy.tsx) and only in Stripe mode.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import type { Stripe, StripeElementsOptions } from "@stripe/stripe-js";
import { CheckCircle2, Lock } from "lucide-react";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { money } from "@/lib/format";
import { createCardSetup, retryPayment, saveCard } from "@/lib/payments/client";
import { MESSAGES } from "@/lib/payments/failures";
import { cardOutcome, mayRetry } from "@/lib/payments/cardFlow";
import { cardLabel } from "@/lib/payments/receipt";
import { ConsentBox } from "./ConsentBox";
import { StripeTestTag } from "./ModeTag";
import { CARD_ONLY, PAYMENT_ELEMENT_OPTIONS, STRIPE_LOAD_ERROR, getStripe, stripeAppearance } from "./stripeLoader";
import { useColorScheme } from "@/lib/colorScheme";

export interface CardSheetProps {
  open: boolean;
  onClose: () => void;
  /** Card currently on file ("Visa •••• 4242"), if any. */
  current?: string | null;
  /** After saving the card, charge what this job still owes (its balance, or a plan visit's deposit) again. */
  retry?: { jobId: string; amount: number; what: string } | null;
  /** The sheet finished. `saved`: the server stored the card. `retryQueued`: the server accepted the retry. */
  onSaved?: (result: { saved: boolean; retryQueued: boolean }) => void;
}


/** "Update card": saves a new card with a SetupIntent, then optionally retries a failed balance. */
export function CardSheet(props: CardSheetProps) {
  const [stripe, setStripe] = useState<Stripe | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!props.open) return;
    let alive = true;
    setLoadError(false);
    getStripe().then(
      (s) => alive && (s ? setStripe(s) : setLoadError(true)),
      () => alive && setLoadError(true),
    );
    return () => {
      alive = false;
    };
  }, [props.open, attempt]);
  const { dark } = useColorScheme();
  const options = useMemo<StripeElementsOptions>(
    () => ({ mode: "setup", currency: "usd", allowedPaymentMethodTypes: CARD_ONLY, appearance: stripeAppearance(dark) }),
    [dark],
  );
  if (!props.open) return null;
  return (
    // Keyed on light/dark: Elements can't change its appearance once mounted.
    <Elements key={dark ? "dark" : "light"} stripe={stripe} options={options}>
      <Inner {...props} loadError={loadError} retryLoad={() => setAttempt((n) => n + 1)} />
    </Elements>
  );
}

type Phase = "form" | "saving" | "saved";

function Inner({ open, onClose, current, retry, onSaved, loadError, retryLoad }: CardSheetProps & { loadError: boolean; retryLoad: () => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [phase, setPhase] = useState<Phase>("form");
  const [consent, setConsent] = useState(false);
  const [ready, setReady] = useState(false);
  const [elementFailed, setElementFailed] = useState(false);
  const [elementKey, setElementKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ confirmed: boolean; card: string | null; retried: boolean; retryError: string | null } | null>(null);
  const lock = useRef(false);

  const save = async () => {
    if (lock.current || !stripe || !elements || !consent || !ready) return;
    lock.current = true;
    setError(null);
    setPhase("saving");
    const stop = (message: string) => {
      setError(message);
      setPhase("form");
    };
    try {
      const submitted = await elements.submit();
      if (submitted.error) return stop(submitted.error.message ?? MESSAGES.card);
      const setup = await createCardSetup(consent);
      if (setup.kind === "error") return stop(setup.message);
      const result = await stripe.confirmSetup({
        elements,
        clientSecret: setup.clientSecret,
        confirmParams: { return_url: window.location.href },
        redirect: "if_required",
      });
      let intentId = result.setupIntent?.id ?? null;
      if (result.error) {
        const already = result.error.setup_intent;
        if (already?.status !== "succeeded" && already?.status !== "processing") return stop(result.error.message ?? MESSAGES.card);
        intentId = already.id;
      }
      const outcome = cardOutcome(intentId ? await saveCard(intentId) : null);
      // The server says the setup did not complete: nothing is on file, so nothing is claimed.
      if (outcome.state === "failed") return stop(outcome.message);
      const card = outcome.state === "saved" && outcome.card ? cardLabel(outcome.card.brand, outcome.card.last4) : null;
      let retryError: string | null = null;
      let retried = false;
      if (retry && mayRetry(outcome)) {
        const queued = await retryPayment(retry.jobId);
        if (queued.kind === "error") retryError = queued.message;
        else retried = true;
      }
      setSaved({ confirmed: outcome.state === "saved", card, retried, retryError });
      setPhase("saved");
      onSaved?.({ saved: outcome.state === "saved", retryQueued: retried });
    } catch {
      stop(MESSAGES.network);
    } finally {
      lock.current = false;
    }
  };

  const busy = phase === "saving";
  const title = (
    <span className="flex flex-wrap items-center gap-2">
      {current ? "Update card" : "Add a card"} <StripeTestTag />
    </span>
  );

  if (phase === "saved" && saved) {
    return (
      <Sheet
        modal={false}
        open={open}
        onClose={onClose}
        title={title}
        footer={
          <Button size="lg" full onClick={onClose}>
            Done
          </Button>
        }
      >
        <div role="status" className="flex flex-col items-center gap-3 py-8 text-center">
          <span className="flex h-20 w-20 items-center justify-center rounded-full bg-brand-soft text-brand animate-fade-in">
            <CheckCircle2 className="h-12 w-12" />
          </span>
          <p className="text-xl font-extrabold">{saved.confirmed ? "Card saved" : "Confirming your card"}</p>
          <p className="max-w-xs text-sm text-ink-2">
            {!saved.confirmed
              ? `Your bank is still confirming this card. It will show as your card on file once that's done${retry ? `; then come back here to pay the ${money(retry.amount)} ${retry.what}` : ""}.`
              : `${saved.card ? `${saved.card} is now the card on file.` : "Your new card is now the card on file."} ${
                  saved.retried && retry
                    ? `We're charging the ${money(retry.amount)} ${retry.what} to it now and will notify you when it's paid.`
                    : !retry
                      ? "It will be used for your balance and scheduled visits."
                      : ""
                }`}
          </p>
          {saved.retryError && retry && (
            <ErrorNote>
              Your card was saved, but the {money(retry.amount)} {retry.what} was not charged: {saved.retryError}
            </ErrorNote>
          )}
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet
      modal={false}
      open={open}
      onClose={busy ? () => {} : onClose}
      title={title}
      footer={
        <div className="space-y-2">
          <Button size="lg" full loading={busy} disabled={!consent || !ready || !stripe} onClick={save}>
            {busy ? "Saving card…" : retry ? `Save card & pay ${money(retry.amount)}` : "Save card"}
          </Button>
          <p className="flex items-center justify-center gap-1 text-center text-[11px] text-ink-3">
            <Lock className="h-3 w-3 shrink-0" />
            {!consent && !busy ? "Tick the box above to continue" : "Secure payment by Stripe"}
          </p>
        </div>
      }
    >
      <div className={clsx("space-y-4", busy && "pointer-events-none opacity-60")} aria-busy={busy}>
        <p className="text-sm text-ink-2">
          {retry
            ? `Enter a card for the ${money(retry.amount)} ${retry.what}. It replaces ${current ?? "the card on file"} for later charges too.`
            : current
              ? `This replaces ${current} for your balance and scheduled plan visits. Nothing is charged now.`
              : "Saved for your balance and scheduled plan visits. Nothing is charged now."}
        </p>
        {loadError || elementFailed ? (
          <div className="space-y-2">
            <ErrorNote>{STRIPE_LOAD_ERROR}</ErrorNote>
            <Button
              variant="secondary"
              onClick={() => {
                setElementFailed(false);
                setReady(false);
                setElementKey((k) => k + 1);
                retryLoad();
              }}
            >
              Try again
            </Button>
          </div>
        ) : (
          <div className="relative min-h-24">
            {!ready && (
              <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 rounded-xl bg-surface-2 text-sm text-ink-3">
                <Spinner className="h-5 w-5" /> Loading secure card form…
              </div>
            )}
            <PaymentElement key={elementKey} options={PAYMENT_ELEMENT_OPTIONS} onReady={() => setReady(true)} onLoadError={() => setElementFailed(true)} />
          </div>
        )}
        <ConsentBox checked={consent} onChange={setConsent} />
        <ErrorNote>{error}</ErrorNote>
      </div>
    </Sheet>
  );
}
