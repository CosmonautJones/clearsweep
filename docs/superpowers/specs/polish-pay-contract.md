# Polish 0.7.0 — payment route contract changes (owner: payments agent)

Adds to `phase3-api-contract.md`; everything there still holds. Types: `src/lib/payments/contract.ts`.
Client helpers (use these, not `fetch`): `src/lib/payments/client.ts` — `startCheckout({…, useSavedCard})`,
`removeCard()`.

## 1. Card forms are card-only (B1)

Every Payment Element is created with `PAYMENT_ELEMENT_OPTIONS` from
`src/components/checkout/stripeLoader.ts`:
`{ layout: "tabs", wallets: { applePay: "never", googlePay: "never", link: "never" } }`.
Reason and the dashboard switch that is also required: `scripts/stripe-testmode.md` §2a.
Any new card form must use the same constant.

## 2. `POST /api/checkout/start` — pay with the card on file (B2)

Request: `CheckoutStartRequest` plus optional **`use_saved_card: true`**. Nothing else about the
card is sent or read (a `payment_method`, brand, last four, customer or amount in the body is
ignored). `consent: true` is still required; `request_id` rules are unchanged.

What the server does with it, after the usual prepare (same checkout session, same intent, same
idempotency key `checkout:<request>:<cents>`):

1. reads the user's profile label (`pay_customer`: `card_brand`, `card_last4`, Stripe customer);
2. lists the cards **attached to that Stripe customer** and takes the default (else the newest);
3. refuses unless that card is a real card (not Link) with the same last four and brand as the label;
4. confirms the intent with it on the server, on-session:
   `paymentIntents.confirm(id, {payment_method, use_stripe_sdk: true})` (SetupIntent when $0 is due).

Answers:

| Answer | Meaning | Browser does |
| --- | --- | --- |
| 200 `{job_id}` | paid and booked | go to the job |
| 202 `{status:"processing", retry_after_ms}` | the bank is settling | poll `complete` |
| 200 `{client_secret, intent_type, deposit, deposit_cents, quote, next_action: "authenticate", saved_card: {brand,last4}}` | the bank wants approval (3-D Secure) | `stripe.handleNextAction({clientSecret})` — **not** `confirmPayment` — then `complete` |
| 402 `card_error` | declined; `error` is the bank's sentence. Checkout still open | show the card form; call start again **without** `use_saved_card`, same `request_id` |
| 402 `saved_card_unavailable` | no card on file the server may charge (removed in Stripe, not the card shown, Link). Nothing charged, checkout still open | same as above, and stop offering the saved card |
| 400 / 401 / 409 / 5xx | exactly as before (`CS001` etc. are decided before any card is touched) | as before |

A 402 never ends the request id. A failed or abandoned bank check leaves the same intent payable:
the next start (either kind) reuses it. Pressing twice, or two tabs: one intent, one charge, one job.

Without `use_saved_card` the route behaves exactly as in phase 3.

## 3. One card on file (B3)

- After a checkout is booked, and after "Update card", the card used becomes the Stripe default
  and **every other card of that customer is detached** (best effort; logged if Stripe refuses).
  At checkout this only happens while the profile's label is that intent's card, so a late replay
  of an old checkout cannot displace the customer's current card.
- "Update card" refuses a Link payment method: 409 `rejected` "Only cards can be saved for later payments."

## 4. `POST /api/payments/card` — remove (B3)

Request: exactly `{ "remove": true }` (any other key with it → 400).

- 200 `{ "removed": true }` — also when there was nothing on file.
- 409 `rejected` — the database's own sentence, word for word (`pay_clear_card`, `CS010`): a
  clean booked, a payment in progress / being checked / outstanding, an active plan
  ("Pause your plan before removing your card."). Nothing changed.
- 502 `unavailable` — not finished (database function missing, or Stripe could not detach). The
  label may already be cleared; **send the same call again**, it completes the detach.
- 401 / 404 / 429 / 503 as on the other calls.

Order on the server: `pay_clear_card(p_user)` (the only gate; clears label + consent) → detach
every card of the returned Stripe customer. The Stripe customer object is kept.

## 5. UI that ships with it

- `StripeCheckout`: with a card on file, a radio group "Pay with Visa •••• 4242" (default) /
  "Use a different card"; the card form is mounted only for the second. Reads the label from
  `useAuth().profile` — no new props, `BookWizard` is untouched.
- `AccountMenu` card section: "Remove card" → inline confirm ("Keep card" / "Remove card") →
  notice with the result or the refusal.
- Demo (simulated mode): unchanged; none of this code is loaded there.

## 6. New error code

`saved_card_unavailable` (402) in `PaymentsErrorCode`; client `FailureCode` `"saved_card"`.
