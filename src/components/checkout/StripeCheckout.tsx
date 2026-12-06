"use client";

// Loaded on demand (see lazy.tsx) and only in Stripe mode: the one place the booking flow imports Stripe.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import type { Stripe, StripeElementsOptions } from "@stripe/stripe-js";
import { BellRing, CheckCircle2, Lock, MapPinOff, RefreshCcw, ShieldCheck } from "lucide-react";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { useAuth } from "@/components/providers/AuthProvider";
import { money } from "@/lib/format";
import { completeCheckout, startCheckout } from "@/lib/payments/client";
import type { CheckoutBooking } from "@/lib/payments/contract";
import {
  IDLE,
  POLL_DELAYS_MS,
  canPay,
  isBusy,
  showsForm,
  chargeCents,
  dropsRequest,
  fallsBackToForm,
  payWith,
  transition,
  type PayWith,
} from "@/lib/payments/checkoutMachine";
import { MESSAGES, MONEY_LINE, type Failure } from "@/lib/payments/failures";
import { cardLabel } from "@/lib/payments/receipt";
import { OrderSummary, type CheckoutLine } from "./OrderSummary";
import { ConsentBox } from "./ConsentBox";
import { StripeTestTag } from "./ModeTag";
import { CARD_ONLY, PAYMENT_ELEMENT_OPTIONS, STRIPE_LOAD_ERROR, getStripe, stripeAppearance } from "./stripeLoader";
import { useColorScheme } from "@/lib/colorScheme";

export interface StripeCheckoutProps {
  open: boolean;
  onClose: () => void;
  /** Itemized quote the customer is agreeing to; null while a changed quote is being fetched. */
  lines: CheckoutLine[] | null;
  /** Dollars due today (the deposit). 0 = nothing to charge now, but a card is still saved. */
  total: number;
  /** The booking request id for this checkout: created once, stored in the draft, reused on every retry. */
  ensureRequest: () => string;
  /** The booking exactly as shown, or null when the wizard isn't complete. */
  buildBooking: () => CheckoutBooking | null;
  /** The signed address token (refreshed if it is about to lapse), or null when the address must be picked again. */
  getLocationToken: () => Promise<string | null>;
  /** Where Stripe sends the customer back to after a redirect-based confirmation: the wizard, which resumes. */
  returnUrl: string;
  /** The clean is booked. Resolves once the wizard has saved what belongs to it; then the sheet shows success. */
  onBooked: (jobId: string) => Promise<void> | void;
  /** Leave for the job page. */
  onDone: () => void;
  /** CS001 / an ended session: the request id is spent and the quote must be fetched again. */
  onQuoteChanged: () => void;
  onNewRequest: () => void;
  /** Out of area, or the address token can't be used: take the customer back to the address. */
  onChangeAddress: () => void;
  onEarlierBooking: (jobId: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function StripeCheckout(props: StripeCheckoutProps) {
  const [stripe, setStripe] = useState<Stripe | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoadError(false);
    getStripe().then(
      (s) => alive && (s ? setStripe(s) : setLoadError(true)),
      () => alive && setLoadError(true),
    );
    return () => {
      alive = false;
    };
  }, [attempt]);

  // While a changed quote reloads there are no lines: keep the last amount so the card form isn't rebuilt.
  const [total, setTotal] = useState(props.total);
  if (props.lines && props.total !== total) setTotal(props.total);
  // What will really be charged: amounts under Stripe's minimum are waived and only the card is saved.
  const cents = chargeCents(total);
  const { dark } = useColorScheme();
  const options = useMemo<StripeElementsOptions>(() => {
    const appearance = stripeAppearance(dark);
    return cents > 0
      ? { mode: "payment", amount: cents, currency: "usd", setupFutureUsage: "off_session", allowedPaymentMethodTypes: CARD_ONLY, appearance }
      : // Setup mode as in Stripe's deferred-intent guide: a SetupIntent is for later (off-session) use by default.
        { mode: "setup", currency: "usd", allowedPaymentMethodTypes: CARD_ONLY, appearance };
  }, [cents, dark]);

  return (
    // Keyed on light/dark: Elements can't change its appearance once mounted.
    <Elements key={dark ? "dark" : "light"} stripe={stripe} options={options}>
      <CheckoutSheet {...props} total={total} loadError={loadError} retryLoad={() => setAttempt((n) => n + 1)} />
    </Elements>
  );
}

function CheckoutSheet({
  open,
  onClose,
  lines,
  total,
  ensureRequest,
  buildBooking,
  getLocationToken,
  returnUrl,
  onBooked,
  onDone,
  onQuoteChanged,
  onNewRequest,
  onChangeAddress,
  onEarlierBooking,
  loadError,
  retryLoad,
}: StripeCheckoutProps & { loadError: boolean; retryLoad: () => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [state, dispatch] = useReducer(transition, IDLE);
  const [consent, setConsent] = useState(false);
  const [elementReady, setElementReady] = useState(false);
  const [elementFailed, setElementFailed] = useState(false);
  const [elementKey, setElementKey] = useState(0);
  // The card on file, as the profile shows it. The label is all the browser ever knows of it:
  // paying with it sends a yes/no, and the server finds the card in Stripe itself.
  const { profile, refreshProfile } = useAuth();
  const savedLabel = cardLabel(profile?.card_brand, profile?.card_last4);
  const [choice, setChoice] = useState<PayWith | null>(null);
  const [savedUnusable, setSavedUnusable] = useState(false);
  const method = payWith({ hasSavedCard: !!savedLabel, unusable: savedUnusable, choice });
  const offersSaved = !!savedLabel && !savedUnusable;
  // The card form is only on screen for a typed card; it loads afresh each time it comes back.
  useEffect(() => {
    if (method === "saved") {
      setElementReady(false);
      setElementFailed(false);
    }
  }, [method]);
  const ready = { consent, elementReady: method === "saved" || elementReady };
  // Double-tap guard that doesn't wait for a render.
  const lock = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // A fresh sheet each time it opens (but never while something is in flight or already decided).
  useEffect(() => {
    if (!open) return;
    dispatch({ type: "reset" });
    setConsent(false);
    setChoice(null);
  }, [open]);

  // Nothing is taken today: no deposit, or one too small to charge (waived by the server).
  const free = chargeCents(total) === 0;
  const waived = free && total > 0;
  const busy = isBusy(state);
  const formError = state.phase === "card_error" || state.phase === "error" ? state.message : null;

  // The request id Stripe has confirmed a payment for. "Check again" must ask about this one, whatever
  // the wizard has minted since.
  const paidRequest = useRef<string | null>(null);

  const failed = useCallback(
    (failure: Failure, stage: "start" | "complete") => {
      if (dropsRequest(failure, stage)) {
        paidRequest.current = null;
        if (failure.code === "quote_changed") {
          // The authorisation was for the old price: it is asked for again with the new one.
          setConsent(false);
          onQuoteChanged();
        } else onNewRequest();
      }
      if (failure.code === "earlier_booking" && failure.jobId) onEarlierBooking(failure.jobId);
      dispatch({ type: "fail", failure, stage });
    },
    [onEarlierBooking, onNewRequest, onQuoteChanged],
  );

  const booked = useCallback(
    async (jobId: string) => {
      await onBooked(jobId);
      // A card typed here is now the card on file (and the only one): show it everywhere straight away.
      void refreshProfile();
      if (alive.current) dispatch({ type: "booked", jobId });
    },
    [onBooked, refreshProfile],
  );

  /** Ask the server to book. Polls while the bank settles; never starts a second payment. */
  const finish = useCallback(
    async (requestId: string) => {
      let r = await completeCheckout(requestId);
      // The payment is done by now: one quiet retry before telling the customer we couldn't confirm.
      if (r.kind === "error" && (r.code === "network" || r.code === "temporary")) {
        await sleep(1500);
        r = await completeCheckout(requestId);
      }
      for (const delay of POLL_DELAYS_MS) {
        if (r.kind !== "processing" || !alive.current) break;
        dispatch({ type: "processing" });
        await sleep(delay);
        const next = await completeCheckout(requestId);
        // A dropped poll is not an answer: keep waiting.
        if (!(next.kind === "error" && (next.code === "network" || next.code === "temporary"))) r = next;
      }
      if (!alive.current) return;
      if (r.kind === "booked") return booked(r.jobId);
      if (r.kind === "processing") return dispatch({ type: "poll_timeout" });
      failed(r, "complete");
    },
    [booked, failed],
  );

  const pay = async () => {
    if (lock.current || !stripe || !elements || !lines || !canPay(state, ready)) return;
    lock.current = true;
    const saved = method === "saved";
    /** A saved-card attempt ended without a payment: show the card form, on this screen, under the same request id. */
    const toForm = (unusable: boolean) => {
      setChoice("new");
      if (unusable) setSavedUnusable(true);
    };
    // Once Stripe has confirmed, a failure must never read as "pay again".
    let stage: "start" | "complete" = "start";
    dispatch({ type: "pay" });
    try {
      // Card-form validation first: nothing leaves the phone with a half-typed card.
      if (!saved) {
        const submitted = await elements.submit();
        if (submitted.error) return dispatch({ type: "card_error", message: submitted.error.message ?? MESSAGES.card });
      }

      const booking = buildBooking();
      if (!booking) return failed({ kind: "error", code: "unknown", message: "Pick a time first" }, "start");
      const locationToken = await getLocationToken();
      if (!locationToken) return failed({ kind: "error", code: "location", message: MESSAGES.location }, "start");

      const requestId = ensureRequest();
      const started = await startCheckout({ requestId, booking, locationToken, useSavedCard: saved });
      if (started.kind === "booked") return void (await booked(started.jobId));
      if (started.kind === "processing") {
        stage = "complete";
        paidRequest.current = requestId;
        dispatch({ type: "confirmed" });
        return void (await finish(requestId));
      }
      if (started.kind === "error") {
        if (saved && fallsBackToForm(started)) toForm(started.code === "saved_card");
        return failed(started, "start");
      }
      // Never charge an amount the customer wasn't shown.
      if (started.depositCents !== chargeCents(total))
        return failed({ kind: "error", code: "quote_changed", money: "not_charged", message: `${MESSAGES.quoteChanged} ${MONEY_LINE.not_charged}` }, "start");

      dispatch({ type: "started" });
      if (saved) {
        // The server confirmed the intent with the card on file. All that can be left for the
        // browser is the bank's own check (3-D Secure), which Stripe.js shows on this page.
        if (!started.authenticate) return failed({ kind: "error", code: "unknown", message: MESSAGES.unknown }, "start");
        const result = await stripe.handleNextAction({ clientSecret: started.clientSecret });
        if (result.error) {
          const intent = result.error.payment_intent ?? result.error.setup_intent;
          if (intent?.status !== "succeeded" && intent?.status !== "processing") {
            toForm(false);
            return dispatch({ type: "card_error", message: MESSAGES.savedCardNotApproved });
          }
        }
      } else {
        const args = { elements, clientSecret: started.clientSecret, confirmParams: { return_url: returnUrl }, redirect: "if_required" as const };
        const result = started.intentType === "setup" ? await stripe.confirmSetup(args) : await stripe.confirmPayment(args);
        if (result.error) {
          // "Already succeeded" (a retry after a lost answer) is not a failure: let the server decide.
          const intent = result.error.payment_intent ?? result.error.setup_intent;
          if (intent?.status !== "succeeded" && intent?.status !== "processing")
            return dispatch({ type: "card_error", message: result.error.message ?? MESSAGES.card });
        }
      }
      stage = "complete";
      paidRequest.current = requestId;
      dispatch({ type: "confirmed" });
      await finish(requestId);
    } catch {
      failed({ kind: "error", code: "network", message: MESSAGES.network }, stage);
    } finally {
      lock.current = false;
    }
  };

  const recheck = async () => {
    if (lock.current) return;
    lock.current = true;
    dispatch({ type: "recheck" });
    try {
      // Never a fresh id here: the question is about the payment already made.
      await finish(paidRequest.current ?? ensureRequest());
    } finally {
      lock.current = false;
    }
  };

  const close = () => {
    if (busy) return;
    if (state.phase === "booked") return onDone();
    onClose();
  };

  const payLabel = free ? (method === "saved" ? "Confirm clean" : "Save card & confirm clean") : `Pay deposit ${money(total)}`;
  const working =
    state.phase === "starting" ? "Processing…" : state.phase === "confirming" ? "Confirming…" : null;

  let body: React.ReactNode;
  let footer: React.ReactNode = null;

  if (state.phase === "booked") {
    body = (
      <Result icon={<CheckCircle2 className="h-12 w-12" />} title={free ? "Booking confirmed" : "Deposit paid"}>
        {free
          ? "Nothing due today. Your card is saved: any balance is charged on approval or when the review window expires."
          : "Your balance is charged to this card on approval or when the review window expires."}
      </Result>
    );
    footer = (
      <Button size="lg" full onClick={onDone}>
        Done
      </Button>
    );
  } else if (state.phase === "completing" || state.phase === "processing") {
    body = (
      <div role="status" className="flex flex-col items-center gap-3 py-10 text-center">
        <Spinner className="h-10 w-10" />
        <p className="text-lg font-extrabold">{state.phase === "completing" ? "Booking your clean…" : "Your bank is still processing the payment"}</p>
        <p className="max-w-xs text-sm text-ink-3">
          {state.phase === "completing"
            ? "Payment received. This takes a few seconds."
            : "This can take up to a minute. Keep this screen open — you won't be charged twice."}
        </p>
      </div>
    );
  } else if (state.phase === "pending") {
    body = (
      <Result tone="warn" icon={<BellRing className="h-11 w-11" />} title="We'll confirm by notification">
        Your payment is still being processed by your bank. As soon as it clears we&apos;ll book your clean and send you a
        notification. You don&apos;t need to pay again.
      </Result>
    );
    footer = (
      <div className="flex gap-2">
        <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" onClick={recheck}>
          Check again
        </Button>
        <Button size="lg" className="min-w-0 flex-1 px-4" onClick={onDone}>
          My Cleans
        </Button>
      </div>
    );
  } else if (state.phase === "unconfirmed") {
    body = (
      <Result tone="warn" icon={<RefreshCcw className="h-11 w-11" />} title="We couldn't confirm your booking yet">
        {state.message} Don&apos;t pay again: if your payment went through, your clean is booked and we&apos;ll show it here.
      </Result>
    );
    footer = (
      <div className="space-y-2">
        {state.message === MESSAGES.auth && (
          <Link href="/login" className="flex h-11 w-full items-center justify-center rounded-full bg-surface-2 text-[15px] font-semibold text-ink hover:bg-line">
            {MESSAGES.signIn}
          </Link>
        )}
        <Button size="lg" full onClick={recheck}>
          Check again
        </Button>
      </div>
    );
  } else if (state.phase === "quote_changed") {
    body = (
      <div className="space-y-4">
        <div role="alert" className="rounded-2xl bg-amber-50 px-4 py-3 text-amber-900">
          <p className="font-extrabold">{state.priceChanged ? "The price changed" : "We couldn't book this clean"}</p>
          <p className="mt-0.5 text-sm">{state.message}</p>
        </div>
        {lines ? (
          <>
            <p className="text-sm font-bold">{state.priceChanged ? "Your new price" : "Today's price"}</p>
            <OrderSummary lines={lines} total={total} />
          </>
        ) : (
          <div role="status" className="flex items-center justify-center gap-2 py-6 text-sm text-ink-3">
            <Spinner className="h-5 w-5" /> Getting the new price…
          </div>
        )}
      </div>
    );
    footer = (
      <div className="flex gap-2">
        <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" onClick={onClose}>
          Not now
        </Button>
        <Button size="lg" className="min-w-0 flex-1 px-4 leading-tight" disabled={!lines} onClick={() => dispatch({ type: "reset" })}>
          {state.priceChanged ? "Continue with new price" : "Try again"}
        </Button>
      </div>
    );
  } else if (state.phase === "out_of_area" || state.phase === "location") {
    body = (
      <Result tone="warn" icon={<MapPinOff className="h-11 w-11" />} title={state.phase === "location" ? "Confirm your address" : "Outside our service area"}>
        {state.message}
        {state.phase === "location" ? ". Your card was not charged." : " Your card was not charged."}
      </Result>
    );
    footer = (
      <Button size="lg" full onClick={onChangeAddress}>
        Change address
      </Button>
    );
  } else if (state.phase === "earlier") {
    body = (
      <div role="status" className="flex justify-center py-10">
        <Spinner />
      </div>
    );
  } else {
    // idle · starting · confirming · card_error · error: the card form stays mounted so nothing typed is lost.
    body = (
      <div className={clsx("space-y-4", busy && "pointer-events-none opacity-60")} aria-busy={busy}>
        {lines && <OrderSummary lines={lines} total={free ? 0 : total} />}
        {free && (
          <p className="text-sm text-ink-2">
            {waived ? `Amounts under $0.50 aren't charged, so the ${money(total)} deposit is waived and nothing is taken today. ` : "Nothing is due today. "}
            {method === "saved"
              ? "Your card on file is used for the balance after your walk-through."
              : "We save your card so the balance can be charged after your walk-through."}
          </p>
        )}

        <div>
          <p className="mb-2 text-sm font-bold">Card</p>
          {offersSaved && (
            <div role="radiogroup" aria-label="Card to pay with" className="mb-3 space-y-2">
              {(
                [
                  ["saved", `Pay with ${savedLabel}`],
                  ["new", "Use a different card"],
                ] as const
              ).map(([value, label]) => (
                <label
                  key={value}
                  className="relative flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border border-line px-3 py-3 has-[:checked]:border-ink-3 has-[:checked]:bg-surface-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand"
                >
                  <input
                    type="radio"
                    name="checkout-card"
                    value={value}
                    checked={method === value}
                    onChange={() => setChoice(value)}
                    className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  />
                  <span aria-hidden className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 border-ink-3 bg-card peer-checked:border-brand">
                    <span className={clsx("h-2.5 w-2.5 rounded-full", method === value && "bg-brand")} />
                  </span>
                  <span className="min-w-0 text-[15px] font-semibold text-ink">{label}</span>
                </label>
              ))}
              {method === "new" && <p className="text-xs text-ink-3">The new card replaces {savedLabel} as your card on file.</p>}
            </div>
          )}
          {/* Stripe.js is needed for the card on file too (the bank's check), so a failed load is said either way. */}
          {method === "saved" && !loadError ? null : loadError || elementFailed ? (
            <div className="space-y-2">
              <ErrorNote>{STRIPE_LOAD_ERROR}</ErrorNote>
              <Button
                variant="secondary"
                onClick={() => {
                  setElementFailed(false);
                  setElementReady(false);
                  setElementKey((k) => k + 1);
                  retryLoad();
                }}
              >
                Try again
              </Button>
            </div>
          ) : (
            <div className="relative min-h-24">
              {!elementReady && (
                <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 rounded-xl bg-surface-2 text-sm text-ink-3">
                  <Spinner className="h-5 w-5" /> Loading secure card form…
                </div>
              )}
              <PaymentElement
                key={elementKey}
                options={PAYMENT_ELEMENT_OPTIONS}
                onReady={() => setElementReady(true)}
                onLoadError={() => setElementFailed(true)}
              />
            </div>
          )}
        </div>

        <ConsentBox checked={consent} onChange={setConsent} />

        <ErrorNote>{formError}</ErrorNote>
        {state.phase === "error" && state.signIn && (
          <Link href="/login" className="flex h-11 w-full items-center justify-center rounded-full bg-surface-2 text-[15px] font-semibold text-ink hover:bg-line">
            {MESSAGES.signIn}
          </Link>
        )}
      </div>
    );
    footer = (
      <div className="space-y-2">
        <Button size="lg" full loading={busy} disabled={!canPay(state, ready) || !stripe || !lines} onClick={pay}>
          {working ?? payLabel}
        </Button>
        {state.phase === "confirming" ? (
          // In the footer so it is on screen wherever the form is scrolled to.
          <p role="status" className="flex items-start justify-center gap-1.5 text-xs font-semibold text-sky-900">
            <ShieldCheck className="mt-px h-3.5 w-3.5 shrink-0" /> Your bank may ask you to approve this payment. Keep this screen open.
          </p>
        ) : (
          <p className="flex items-center justify-center gap-1 text-center text-[11px] text-ink-3">
            <Lock className="h-3 w-3 shrink-0" />
            {!consent && showsForm(state) && !busy ? "Tick the box above to continue" : "Secure payment by Stripe"}
          </p>
        )}
      </div>
    );
  }

  return (
    <Sheet
      modal={false}
      open={open}
      onClose={close}
      title={
        <span className="flex flex-wrap items-center gap-2">
          Checkout <StripeTestTag />
        </span>
      }
      footer={footer}
    >
      {body}
    </Sheet>
  );
}

function Result({ icon, title, children, tone = "good" }: { icon: React.ReactNode; title: string; children: React.ReactNode; tone?: "good" | "warn" }) {
  return (
    <div role="status" className="flex flex-col items-center gap-3 py-8 text-center">
      <span
        className={clsx(
          "flex h-20 w-20 items-center justify-center rounded-full animate-fade-in",
          tone === "good" ? "bg-brand-soft text-brand" : "bg-amber-100 text-amber-700",
        )}
      >
        {icon}
      </span>
      <p className="text-xl font-extrabold">{title}</p>
      <p className="max-w-xs text-sm text-ink-2">{children}</p>
    </div>
  );
}
