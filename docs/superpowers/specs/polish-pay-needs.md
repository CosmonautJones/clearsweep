# Polish 0.7.0 — what the payment routes need from the database

Owner: payments agent (worktree `wt4-pay`). Read together with
`/home/claude/wt4-db/docs/superpowers/specs/polish-db-interface.md` (section A2), which already
matches this. Route contract: `polish-pay-contract.md`.

## 1. `pay_clear_card(p_user uuid) returns jsonb` — service role only (as in your A2)

The route relies on exactly these points:

- **It is the only gate.** The route calls it FIRST and detaches the card(s) in Stripe only
  after it returned. A refusal must therefore change nothing.
- **Refusals carry customer wording** (`P0001` or a `CS…` code — `CS010` is fine): the route
  answers 409 `rejected` with the message word for word.
- **Repeatable.** When nothing is on file it must still succeed and still return the stored
  customer id (`cleared: false`), because the route may have died between this call and the
  Stripe detach and is simply called again.
- **Return**: `{ "stripe_customer_id": "cus_… or null", "cleared": bool, … }`. The route reads
  only `stripe_customer_id` (a bare text return would also be understood). Anything that is
  not an object/string/null is treated as a failure (5xx), never as success.
- Please keep refusing while a checkout of the user is `paid` and not yet booked (your first
  row): finalize would write the card label back after the card was detached.
- The Stripe customer id is kept (the customer object stays; only its cards are detached).

## 2. `pay_customer(p_user)` — unchanged, but two keys are now load-bearing

`card_brand` and `card_last4` (already documented in phase 3). Paying with the card on file
compares Stripe's card with these: the customer is only ever charged on the card the app
showed them. If they are null the saved-card request is refused (`saved_card_unavailable`,
nothing charged, the customer types a card instead).

## 3. Checkout functions — no change needed

Paying with the card on file uses the SAME checkout session, the SAME PaymentIntent /
SetupIntent (same idempotency key, same `pay_attach_checkout_intent`) and the SAME
`pay_mark_checkout_paid` → `pay_finalize_checkout` calls with the brand / last four Stripe
reports for the intent. The only difference is that the server confirms the intent with the
customer's saved payment method instead of the browser confirming it with a typed card. So
`pay_prepare_checkout` / `pay_finalize_checkout` must simply keep working when the card
passed in `p_card_brand` / `p_card_last4` equals the one already on the profile (consent is
recorded again — the box is ticked again at every checkout).

## 4. Nothing else

One card on file is enforced in Stripe by the routes (after a card is saved, every other card
of that Stripe customer is detached); the database keeps a single label as today.

## Functions the routes call that are new in migration 20

| Function | Used by | If it is missing |
| --- | --- | --- |
| `pay_clear_card` | `POST /api/payments/card {remove: true}` | 502 `unavailable` ("We couldn't reach the booking system"), nothing detached in Stripe |
