# ClearSweep pilot — phase 3 contracts (v0.6.0): real money

Parent design: `2026-11-28-clearsweep-pilot-design.md`. Status: approved in chat ("let's continue
to next phase"). Travis's decisions so far: real cards from day one; one Stripe account for
BrightClean (customers pay BrightClean; she pays cleaners through payroll); free tiers for now.

## Goals

- A real customer's card is charged the deposit at booking, the balance when the clean is
  approved (or auto-approved), and refunded or kept by the cancellation rules — with no path
  that charges twice, books without paying, or pays without booking.
- Everything can be proven in Stripe **test mode** before a live key exists.
- The public demo keeps working exactly as today (simulated payments, no keys).
- Booking location is decided by the server, not the phone.

## Non-goals (this phase)

Paying cleaners through the app (Stripe Connect); subscriptions billed by Stripe Billing (plan
visits are charged per visit); invoices/tax; Apple/Google Pay polish; hiding cleaner-pay figures
from customers' own job rows (decision for the owner — see "Open decision").

## Anti-goals

- Card numbers or Stripe secret keys ever touching our database, logs, or the client bundle.
- A clean being marked paid from anything the browser says. Only Stripe (server-verified
  PaymentIntent state or a signature-verified webhook) can do that.
- A double charge under retry, double tap, lost response, concurrent webhook + client call.

## Modes

`app_settings.payments_mode text not null default 'simulated' check in ('simulated','stripe')`.
- `simulated` (demo DB, and any DB until switched): today's behaviour, unchanged.
- `stripe`: the client can no longer call `confirm_clean` (raises
  `'Online payment is required to book'`); bookings are created only by the server after Stripe
  confirms the deposit. Switched by `private.set_payments_mode('stripe')` (SQL editor only),
  and automatically refused unless `app_settings.live` is true.

The app reads the mode from `app_settings` and from `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`; if
the DB says `stripe` but the key is missing the wizard shows "Online booking is being set up".

## Data

- `profiles.stripe_customer_id text` (not selectable by the client: no column grant; read only
  by service role), `profiles.card_brand text`, `profiles.card_last4 text`,
  `profiles.card_consent_at timestamptz` (when they agreed to later charges).
- `payments` gains: `status text not null default 'succeeded'
  check in ('pending','succeeded','failed','refunded','cancelled')`, `stripe_payment_intent_id text
  unique`, `stripe_refund_id text unique`, `failure_message text`, `attempts int not null
  default 0`, `updated_at`. Existing rows are `succeeded`. Sums shown to users count only
  `succeeded` rows.
- `checkout_sessions (id uuid pk = the wizard's booking request id, customer_id, payload jsonb
  (the exact confirm_clean arguments), quote jsonb, deposit numeric, stripe_payment_intent_id
  text unique, status text check in ('open','paid','booked','expired','failed'), job_id uuid,
  created_at, expires_at default now() + 2 hours)`. RLS: no client access at all.
- `payment_tasks (id uuid pk, job_id, kind text check in ('balance','refund','deposit_visit'),
  amount numeric, status text check in ('queued','processing','done','failed','cancelled'),
  attempts int, next_attempt_at, last_error text, payment_id uuid, created_at, updated_at)`,
  unique `(job_id, kind)` where status in ('queued','processing','done'). No client access.
- `jobs.balance_status text` — null | `'due'` | `'paid'` | `'failed'`; `jobs.deposit_status`
  likewise for auto-scheduled visits.
- `stripe_events (id text pk, type text, received_at)` — webhook de-duplication.

## Server routes (Node runtime, `force-dynamic`, service-role client, never cached)

All money maths is in integer cents on the server; amounts come from the database quote, never
from the request body.

1. `POST /api/checkout/start` — auth: Supabase bearer token (verified like `/api/geocode`).
   Body: `{request_id, booking: {…confirm_clean args…}, location_token, consent: true}`.
   - Verifies `location_token` (below) and overwrites `p_lat/p_lng/p_address` from it.
   - Calls `private.prepare_checkout(user, request_id, payload)` which validates exactly as
     `confirm_clean` would without writing a job (window rules, rooms + photo refs, service
     area, baseline rule, credits) and returns `{quote, deposit}`; stores/refreshes the
     `checkout_sessions` row. A request_id that is already `booked` returns `{job_id}`.
   - Ensures a Stripe Customer (stored on the profile), creates or reuses a PaymentIntent
     (`amount = deposit`, `currency usd`, `customer`, `setup_future_usage: 'off_session'`,
     `automatic_payment_methods`, metadata `{checkout_session, user}`, idempotency key
     `checkout:<request_id>:<deposit cents>`). Deposit 0 (credit redemption) → a SetupIntent
     instead, so a card is still on file for the balance.
   - Returns `{client_secret, intent_type, deposit, quote}`.
2. `POST /api/checkout/complete` — auth bearer. Body `{request_id}`. Retrieves the intent from
   Stripe; if `succeeded` (or `processing` → 202), calls `private.finalize_checkout(session)`
   which, in one transaction and idempotently: creates the job exactly as `confirm_clean`
   does, writes the `deposit` payment row with the intent id, saves card brand/last4 +
   `card_consent_at`, marks the session `booked`. If the quote changed since `start`
   (price moved): refund the intent in full and return 409 `{code: 'CS001'}`.
   Returns `{job_id}`.
3. `POST /api/stripe/webhook` — raw body, `Stripe-Signature` verified with
   `STRIPE_WEBHOOK_SECRET`; each event id recorded in `stripe_events` first (duplicate → 200).
   Handles `payment_intent.succeeded` (finalize a checkout the client never completed; mark a
   balance/visit payment succeeded), `payment_intent.payment_failed`, `charge.refunded`,
   `setup_intent.succeeded`. Unknown events → 200.
4. `POST /api/payments/run` — header `x-payments-secret` = `PAYMENTS_SECRET` (constant-time).
   Drains `payment_tasks` due now (max 20, each claimed with `for update skip locked`):
   - `balance` / `deposit_visit`: off-session PaymentIntent (`confirm: true, off_session: true`,
     saved default payment method, idempotency key `task:<id>:<attempt>`). Success → payment
     row `succeeded`, `jobs.balance_status = 'paid'`. Card error → `failed`, notification
     `payment_failed` to the customer ("update your card") and the owner; retried at +1 day and
     +3 days, then left `failed` for the owner.
   - `refund`: `refunds.create` against the deposit intent (idempotency key `refund:<job>`),
     payment row `refunded`.
   Kicked by the database the same way notifications are (`private.payments_config`, pg_net,
   plus pg_cron every 5 minutes).
5. `POST /api/payments/card` — auth bearer → SetupIntent client secret for "Update card";
   `POST /api/payments/retry` — auth bearer, `{job_id}`: re-queues a failed balance for the
   customer's own job after a card update.

## Database behaviour in `stripe` mode

- `finalize_job` (approval, auto-approve): instead of writing a `balance` payment directly,
  inserts a `balance` task and sets `balance_status = 'due'`; the job still becomes
  `completed`. `simulated` mode unchanged.
- `cancel_job` / `confirm_cancellation` / `owner_cancel_job` / customer no-show: the refund vs
  forfeit decision is unchanged; a refund writes a `pending` refund payment + `refund` task; a
  forfeit just records `forfeit` (the money was already taken). Pending balance tasks for a
  cancelled job are cancelled.
- `generate_recurring_visits`: creates the job with `deposit_status = 'due'` and a
  `deposit_visit` task, only for customers with `card_consent_at` and a saved card; otherwise
  skips them and notifies the customer once (`card_needed`). A `deposit_visit` that finally
  fails cancels that visit and tells customer and owner.
- Approved scope adjustments change the balance owed (already reflected in `estimated_price`).
- New notification kinds: `payment_failed`, `payment_succeeded` (balance receipt),
  `refund_issued`, `card_needed`.
- `owner_overview` money figures count only succeeded payments and show "Unpaid balances".
- Owner RPC `owner_retry_payment(p_job_id)` and `owner_mark_paid_offline(p_job_id, p_note)`
  (records an `adjustment`-kind note payment and clears `failed`).

## Location is decided by the server

- `/api/geocode` results gain `token`: `base64url(payload).hmac`, HMAC-SHA256 with
  `GEOCODE_SIGNING_SECRET` over `{label, lat, lng, exp}` (30 min, 5-decimal coords).
- `/api/checkout/start` requires a valid token in `stripe` mode and takes address + coords from
  it. `quote_job` previews are unaffected (a faked preview cannot be booked).
- Owner hub form: unchanged (owner-entered).

## Client

- Wizard checkout in `stripe` mode: Stripe Payment Element (`@stripe/stripe-js`,
  `@stripe/react-stripe-js`) in the existing checkout sheet; explicit consent line with
  checkbox: "I authorise BrightClean to charge this card for the balance when I approve the
  clean, and the deposit for my scheduled plan visits." → start → confirm → complete → job page.
  Handles 3-D Secure, declines (Stripe's message), lost response (resume from the stored
  request id: `complete` first, then `start`), quote changed (CS001 flow as today).
- Job page: real receipt (statuses: paid, pending, failed with "Update card and retry",
  refunded). Account menu: card on file (brand •••• last4) + "Update card".
- Owner: unpaid/failed balances list on overview; retry / mark paid offline on the job sheet.
- All "TEST MODE", "Demo Visa", "simulated" wording appears only in `simulated` mode.
- Demo mode: no Stripe code is loaded.

## Environment variables

`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`PAYMENTS_SECRET`, `GEOCODE_SIGNING_SECRET`, plus existing `SUPABASE_SERVICE_ROLE_KEY`,
`APP_URL`. Routes return 503 when their keys are missing.

## Testing

- SQL suite `tests/pilot-payments.sql`: both modes; every transition above; idempotency of
  finalize (called twice, and concurrently with the webhook path); no client access to the new
  tables/columns; totals count only succeeded rows; all earlier suites still pass.
- Unit + handler tests with a mocked Stripe client for every route, including: amount taken
  from the DB not the body; wrong user's request id; replayed webhook; bad signature; quote
  changed → refund; card decline; SCA required off-session; partial config → 503; no secret in
  responses, logs or the client bundle.
- A scripted test-mode run (`scripts/stripe-testmode.md`) for Travis: test cards
  4242…, 4000 0025 0000 3155 (3-D Secure), 4000 0000 0000 9995 (decline), 4000 0000 0000 0341
  (attaches, fails later off-session).

## Open decision for the owner

Customers can currently read `crew_payout` and the payout fields of the quote on their own job.
Hiding them means moving those fields to an owner/crew-only table and changing every screen
that reads a job. Do it now, or accept it for the pilot?

## What only Travis and his partner can do

Create the Stripe account (test mode needs only an email), copy the three test keys into
Vercel, add the webhook endpoint in the Stripe dashboard, and — before live mode — complete
Stripe's business verification and connect the bank account.
