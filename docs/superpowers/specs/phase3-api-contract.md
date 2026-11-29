# Phase 3 — API contract for the UI (owner: payments API engineer)

Types: `src/lib/payments/contract.ts` (types + two tiny constants; safe in client components).
All routes: `POST`, `Content-Type: application/json`, `Authorization: Bearer <supabase access_token>`,
body ≤ 200 KB. Every non-2xx body is `PaymentsError = {error, code, details?, refunded?}` — `error`
is always safe to show. 503 `not_configured` = "Online booking is being set up".

## `refunded` on a 409 `CS001` — exact meaning (both routes)
| `refunded` | Meaning | Tell the customer |
| --- | --- | --- |
| `true` | Card was charged; the money has already been sent back | "…we refunded your card." |
| `false` | Card was charged; the refund is queued and will arrive | "…your payment is being refunded." |
| absent | Card was **never** charged (any refusal before payment, `CS006`, a $0 checkout) | "…your card was not charged." |

`reason` (optional string, ≤ 300 chars, 409 `CS001` only): the database's own sentence for why it
would not book, present **only when the refusal is not a price change** (time passed, address no
longer served, "This payment was replaced by a newer one"). Show it in place of the stock
"quote changed" sentence, followed by the money line from `refunded`. `error` is unchanged (stock
sentence + money) so older clients keep working.

`complete` never answers `payment_incomplete` while an earlier intent of the same checkout holds or
may hold money (two tabs): it answers 202 while that payment is settling and 409 `CS001` with
`refunded` once it has landed (it is refunded, the checkout itself stays usable).

Do not infer it from the route: `start` can answer `true`/`false` (the request was already paid in
another tab and could not be booked) and `complete` can answer with it absent ($0 checkout).
A partial refund is never reported as `true`.

## Cards only — required Elements option
Every PaymentIntent and SetupIntent is created with `allowed_payment_method_types: ["card"]`
and **without** `automatic_payment_methods` (the two are mutually exclusive; API
`2026-11-18.endive`; `payment_method_types` is no longer writable). Elements created in
deferred mode (`mode: "payment" | "setup"`, no client secret) must pass
**`allowedPaymentMethodTypes: ["card"]`** — not `paymentMethodTypes`, which Stripe.js on this
version refuses with an integration error.

## `GET /api/geocode?q=` (changed)
Each result may now carry `token` (string). Keep the token of the suggestion the customer picked and
send it as `location_token`. Demo fallback results have no token. Tokens last 30 minutes: on
`location_invalid` ask the customer to pick the address again.

## `POST /api/checkout/start`
Request `CheckoutStartRequest`:
```jsonc
{ "request_id": "<uuid, the wizard's checkout key>",
  "booking": { "expected_total": 180, "expected_deposit": 90, "expected_cancel_hours": 24,
               "booking_type": "…", "tier": "…", "sqft": 1400, "bedrooms": 3, "bathrooms": 2,
               "flooring": ["hardwood"], "condition": "moderate",
               "scheduled_window": "<iso>", "scheduled_end": "<iso>",
               "layout_notes": null, "rooms": [/* RoomDraft */], "plan": null },
  "location_token": "<token from /api/geocode>",
  "consent": true }
```
(= the `confirm_clean` arguments without `p_`, minus address/lat/lng/card — the server takes the
address and coordinates from the token.)

- 200 `{client_secret, intent_type: "payment"|"setup", deposit, deposit_cents, quote}` →
  `intent_type === "payment"`: `stripe.confirmPayment({elements, clientSecret, redirect: "if_required"})`;
  `"setup"` (deposit $0): `stripe.confirmSetup(...)`. Then call complete.
- 200 `{job_id}` → already booked (replay / lost response / it was already paid). Go to the job page.
- 202 `{status: "processing", retry_after_ms}` → an earlier payment for this request is still settling.
- 400 `invalid_request` | `consent_required` | `location_invalid`; 401; 409 `CS001` (quote changed —
  `refunded: true` if a payment had been taken), `CS004` (`details` = earlier job id), `CS005`,
  `rejected` (any other database rule; message shown as is); 402 `card_error`; 502/503 `unavailable`.

Calling start again with the same `request_id` is safe: the same PaymentIntent is reused while the
deposit is unchanged; if the deposit changed, the old intent is cancelled and a new one returned.
After a `CS001` use a **new** `request_id`.

## `POST /api/checkout/complete`
Request `{request_id}`.
- 200 `{job_id}` (idempotent).
- 202 `{status: "processing", retry_after_ms}` → poll again (the webhook also finishes the booking).
- 404 `not_found` (unknown id, or another user's — indistinguishable).
- 409 `payment_incomplete` (not paid yet: stay on the payment form) | `CS001` + `refunded: true`
  (paid, the quote moved meanwhile, refunded in full: refresh the quote, new `request_id`) | `CS004` | `CS005` | `rejected`.

- 409 `CS006` — the checkout was closed before any payment existed.

**After any 409 other than `payment_incomplete`, mint a new `request_id`** (the old checkout is
closed in the database; reusing it answers `CS006`).

Resume after a lost response (stored request id): call `complete` first; on 404/`payment_incomplete`
call `start`.

## `POST /api/payments/card`
- Body `{}` → 200 `{client_secret, intent_type: "setup"}`; confirm with `stripe.confirmSetup`.
  409 `rejected` ("Card payments are not switched on yet.") when `payments_mode` is not `stripe` or
  the site is not live — nothing is created in Stripe.
- Body `{setup_intent: "seti_…"}` (after confirmSetup) → 200 `{card: {brand, last4}}`, or 202 processing,
  409 `payment_incomplete`, 404 if it is not this user's.

## `POST /api/payments/retry`
Request `{job_id}` → 200 `{queued: true}`; 404 `not_found`; 409 `rejected` (nothing failed to retry).
`rejected` carries the database's own message word for word — the daily retry cap, and a payment whose last charge has an unknown outcome (the owner has to check it
in Stripe first); show the message as is.
The outcome arrives on the job row (`balance_status`) and as a notification.

## Not called by the browser
`POST /api/stripe/webhook` (Stripe), `POST /api/payments/run` (database, `x-payments-secret`).
