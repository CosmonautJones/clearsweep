# Phase 3 — database interface for the payment routes and UI

Migration: `supabase/migrations/20261201000019_pilot_payments.sql`. Tests: `tests/pilot-payments.sql`.
This file is the contract between the database and the server routes / UI. It is kept in step
with the migration.

## How the routes call the database

- Every function the routes need is in schema **`public`** with a **`pay_`** prefix, so
  supabase-js `.rpc('pay_…')` with the **service-role key** reaches it. `anon` and
  `authenticated` cannot execute any of them (revoked; tested). Never call them with a user's
  token.
- All are `security definer` with an explicit `search_path`. Arguments are passed by name
  (`p_…`) exactly as written below.
- Money in the database is `numeric` dollars. Every amount that crosses this boundary is also
  given in **integer cents** (`…_cents = round(x * 100)::int`); use the cents fields with
  Stripe and never recompute them.
- Errors are plain `raise exception` messages meant for the user (PostgREST `message`), with
  the existing custom codes in `code`: `CS001` quote changed, `CS005` outside the service
  area, plus new `CS006` (this checkout has ended — mint a new request id) and `CS007`
  (Stripe customer mismatch — call start again).
- **Acting for a user.** Booking functions use `auth.uid()`. `pay_prepare_checkout` and
  `pay_finalize_checkout` set `request.jwt.claims` (and `request.jwt.claim.sub`) to the
  customer for the duration of the booking call (transaction-local `set_config`) and put the
  caller's values back before returning. Nothing else is needed from the route; the
  customer's id comes from the verified bearer token (`p_user`) or from the stored session
  (finalize).

## Modes

`app_settings.payments_mode` is `'simulated'` (default) or `'stripe'`; readable by the client
(`select payments_mode, live from app_settings`).

- `simulated`: everything behaves exactly as before this migration.
- `stripe`: the client RPC `confirm_clean` raises `Online payment is required to book`.
  Bookings are created only by `pay_finalize_checkout`.
- Each job records the mode it was booked under in `jobs.payments_mode`; approval, cancellation
  and refunds follow **the job's** mode, so jobs booked before a switch finish the way they
  started.
- Switch (SQL editor only): `select private.set_payments_mode('stripe');` — refused unless
  `app_settings.live` is true. `select private.set_payments_mode('simulated');` switches back.

## Columns the UI reads

- `profiles.card_brand`, `profiles.card_last4`, `profiles.card_consent_at` (own row, as today).
  The Stripe customer id is **not** on `profiles` (it lives in `private.stripe_customers`), so
  `select("*")` keeps working.
- `payments.status` (`pending | succeeded | failed | refunded | cancelled`),
  `payments.failure_message`, `payments.attempts`, `payments.updated_at`,
  `payments.stripe_payment_intent_id`, `payments.stripe_refund_id`.
  **Totals shown to users must sum only `status = 'succeeded'` rows** (a Stripe refund row is
  `pending` then `refunded`, with a negative amount; show it as "Refunded").
  There is **no `payments.note`**: the owner's free text for "paid offline" is in
  `payment_owner_notes (payment_id, note, created_at)`, readable by the owner only
  (`select note from payment_owner_notes where payment_id = …`). Customers and cleaners see the
  payment row (`kind = 'adjustment'`, `method_label = 'Paid offline'`) and nothing else.
  A row with `status = 'cancelled'` and `method_label = 'Waived (under $0.50)'` is an amount
  too small to charge; `kind = 'forfeit'`, `status = 'cancelled'`, `method_label = 'Not
  collected'` is a cancellation fee that was never taken. Neither is money.
- `jobs.payments_mode`, `jobs.balance_status` and `jobs.deposit_status`:
  `null | 'due' | 'paid' | 'failed' | 'checking'`. **`'checking'`** = the last charge has an
  unknown outcome and the owner is looking it up in Stripe: show "We're checking your
  payment", offer **no** retry and no "update card". It is set when the task is parked and
  replaced by `'due'` / `'paid'` when the owner resolves it. (Use this, not the wording of
  `payments.failure_message`.)
- `owner_overview()` keeps every existing key and adds:
  - `collected` — succeeded money in minus refunds. In a live database only card-mode jobs
    count (simulated rows from before the switch are not money); in the demo all rows count.
  - `unpaid_balances` (dollars) and `unpaid`: array of `{job_id, customer_id, kind, amount,
    status: 'due' | 'failed' | 'checking', attempts, outcome_unknown, next_attempt_at, last_error}`.
  - `unpaid_detached`: array of `{task_id, kind, amount, status: 'processing' | 'failed',
    can_write_off, outcome_unknown, last_error, created_at}` — charges whose clean no longer
    exists (account deleted). `can_write_off` is false while the charge is still with Stripe
    (`processing`): show it, offer nothing. Otherwise the only action is
    `owner_write_off_payment(task_id)`.
  - `uncollected_forfeits`: array of `{job_id, customer_id, amount, cancelled_at,
    cancel_reason}` (last 60 days) — late cancellations / no-shows on plan visits whose
    deposit had not been collected, so nothing was kept. Information for the owner; there is
    no automatic charge.
- New notification kinds: `payment_failed`, `payment_succeeded`, `refund_issued`,
  `card_needed`.

## Checkout

### `pay_prepare_checkout(p_user uuid, p_request_id uuid, p_payload jsonb) returns jsonb`

Validates by running the real booking (`confirm_clean`'s own code) inside a savepoint that is
always rolled back, so it raises exactly what `confirm_clean` would (same messages and codes)
and writes no job. Then stores / refreshes the `checkout_sessions` row (2-hour expiry).

`p_payload` keys = `confirm_clean`'s parameters without `p_request_id`:
`p_expected_total`, `p_expected_deposit`, `p_expected_cancel_hours` (**required** — what the
customer saw; a difference raises `CS001` as today), `p_booking_type`, `p_tier`, `p_address`,
`p_lat`, `p_lng`, `p_sqft`, `p_bedrooms`, `p_bathrooms`, `p_flooring` (JSON array of strings),
`p_condition`, `p_scheduled_window`, `p_scheduled_end`, `p_layout_notes`, `p_rooms`, `p_plan`,
plus **`consent: true`** (required; otherwise `Please authorise the card to continue`).
The route must overwrite `p_address`, `p_lat`, `p_lng` from the location token first.

Returns

```json
{ "status": "open", "request_id": "…", "quote": { … }, "total": 180.00, "deposit": 45.00,
  "total_cents": 18000, "deposit_cents": 4500, "intent_type": "payment",
  "stripe_customer_id": "cus_… or null", "stripe_payment_intent_id": "pi_… or null",
  "superseded_intent_id": "pi_… or null", "email": "…", "full_name": "…", "expires_at": "…" }
```

or, when this request id already produced a booking, `{ "status": "booked", "job_id": "…" }`.

- `intent_type` is `"setup"` when `deposit_cents = 0` — create a SetupIntent; otherwise a
  PaymentIntent for exactly `deposit_cents`. **`deposit_cents` is what to charge now**: it is 0
  for a credit redemption *and* for a deposit under 50 cents (Stripe's minimum), which is
  waived — `deposit` (dollars) may then be e.g. 0.38 while `deposit_cents` is 0. The same
  applies to `pay_checkout().deposit_cents`; `pay_finalize_checkout` expects that number.
- `stripe_payment_intent_id` is the intent already attached for this exact deposit (reuse it).
  When the deposit changed since the last call it is null and the old id is returned as
  `superseded_intent_id`: cancel that intent in Stripe (best effort).
- Errors: `Checkout not found` (request id belongs to someone else), `CS006` (the session was
  closed by a failed finalize; the wizard must mint a new request id).

### `pay_checkout(p_user uuid, p_request_id uuid) returns jsonb`

Read-only; what `/api/checkout/complete` needs to find the intent. **Null** when the request
id is unknown **or belongs to another user** (answer 404 for both), else
`{ "status": "open|paid|booked|expired|failed", "job_id": "… or null",
"stripe_payment_intent_id": "pi_…/seti_… or null", "deposit_cents": 4500,
"superseded_intent_ids": ["pi_…"] }`. `superseded_intent_ids` (always present, possibly `[]`)
are this session's earlier intents; when the session is open with no current intent, check
them in Stripe — one that was paid is finalized with its own id and gets `amount_mismatch` +
refund.
(`paid` is reserved and never written today.)

### `pay_attach_checkout_intent(p_request_id uuid, p_user uuid, p_intent_id text, p_stripe_customer_id text) returns void`

Records the intent (PaymentIntent or SetupIntent id) on the open session and the Stripe
customer for the user (first writer wins; a different stored customer raises `CS007`).
`Checkout not found` for another user's or a closed / expired session.

**Replacing the intent is allowed** (same deposit or not — e.g. the stored one was cancelled
in Stripe): attach the new id. The old id is kept in the session's superseded list, so if it
later turns up paid, `pay_payment_by_intent` returns it as `type: 'checkout', superseded:
true` and `pay_finalize_checkout` answers `amount_mismatch` and queues its full refund — the
session and its current intent are not affected, and it can still be booked once. A superseded
id can never be attached again (`This payment belongs to another checkout`).

### `pay_mark_checkout_paid(p_request_id uuid, p_intent_id text, p_amount_cents integer, p_card_brand text, p_card_last4 text) returns void`

**New — please call it** (complete route and webhook) as soon as Stripe says the intent
`succeeded`, as its own call, immediately before `pay_finalize_checkout` with the same
arguments. It sets the session to `paid` (only for the session's current intent, only while
it is `open` / `expired`; otherwise a no-op, and it is safe to repeat). **`p_amount_cents` is
what Stripe still holds** (`amount_received − amount_refunded`): calling it again on a `paid`
session with a **lower** amount (somebody refunded in Stripe) replaces the stored figure; a
higher one is ignored. That is what lets the
database notice money that was taken but never booked: the 5-minute cron finalizes any
session that has been `paid` for more than 15 minutes with the recorded values — **booked**
if the booking is still valid and the amount held is the deposit, otherwise closed with the
**refund of what is held queued** — and notifies the owner once if it ended in a refund or
cannot be finalized at all (it keeps trying; the alert says not to refund in Stripe by hand).
A session still `paid` **24 hours** after payment is no longer booked by anyone: the sweep
closes it (`quote_changed`, "Not booked within 24 hours of payment"), queues the refund of
what is held and tells the owner. Without
this call nothing changes from before: the database cannot see a payment nobody told it
about. A `paid` session answers `pay_checkout` with `status: 'paid'` (finalize it), refuses
`pay_prepare_checkout` (`CS006`) and `pay_attach_checkout_intent`.

### `pay_finalize_checkout(p_request_id uuid, p_intent_id text, p_amount_cents integer, p_card_brand text, p_card_last4 text) returns jsonb`

Call only after Stripe says the intent `succeeded` (client `complete` route **and** the
`payment_intent.succeeded` / `setup_intent.succeeded` webhook — both may call it, in any
order, any number of times). `p_amount_cents` = `intent.amount_received` (0 for a SetupIntent).

Returns `{ "job_id": "… or null", "status": "booked" | "quote_changed" | "amount_mismatch",
"reason": "…", "refund_task_id": "… or null" }`.

- `booked`: the job exists (created now or by an earlier call — same `job_id`), deposit
  payment row is `succeeded` with the intent id, card + consent saved.
- `quote_changed`: the booking could not be made at the price paid (price moved, slot passed,
  no longer serviceable, …; `reason` holds the message). No job. Return 409 `{code:'CS001'}`.
- `amount_mismatch`: the amount paid is not the session's deposit, or the intent is not the
  session's current intent. No job. **Refund protocol:** when the route sees the intent partly
  or fully refunded in Stripe, it passes `p_amount_cents` = what Stripe **still holds**
  (possibly 0). That is never the deposit, so the answer is `amount_mismatch`, the session is
  closed, and a refund task is queued only for a positive remainder (`refund_task_id` null
  for 0). It never books.
- **Refunds for the last two are queued by the database** in the same transaction (a `refund`
  payment task for that intent, `refund_task_id`). Do **not** call `refunds.create` yourself
  in the complete route; drain tasks (same code as `/api/payments/run`) or let the kick do it.
  The session is closed (`failed`); the wizard must start again with a new request id.
- Raises `Checkout not found` for an unknown request id.
- An expired session that was nevertheless paid is still booked if the booking is still valid
  (expiry only stops new payment attempts).
- `p_card_brand` / `p_card_last4` may be null (wallets, or Stripe did not say): the booking is
  made and consent recorded; the receipt label is `Card on file`.

## Payment tasks (`/api/payments/run`)

### `pay_claim_payment_tasks(p_limit integer) returns setof jsonb`

Claims up to `p_limit` (max 20) due tasks (`for update skip locked`), marks them
`processing`. Also re-claims tasks stuck in `processing` for more than 10 minutes **with the
same attempt number and idempotency key** — but only until 23 hours after that attempt was
first claimed (Stripe may forget idempotency keys after 24 h). Past that the task is **parked**
(see "Unknown outcomes") and never handed out again automatically. `customer_id` and
`stripe_customer_id` can be null on a refund whose customer deleted their account. A charge
whose job was deleted while it was `processing` is never handed out again (there is nobody to
charge); it only waits for its result. Each row:

```json
{ "task_id": "…", "kind": "balance" | "deposit_visit" | "refund", "job_id": "… or null",
  "checkout_session_id": "… or null", "customer_id": "…", "amount_cents": 13500,
  "currency": "usd", "stripe_customer_id": "cus_… or null",
  "payment_intent_id": "pi_… (refund: the intent to refund; otherwise null)",
  "attempt": 1, "idempotency_key": "task:<id>:1" }
```

- **Use `idempotency_key` verbatim** (`task:<task id>:<attempt>` for charges, `refund:<task id>`
  for refunds). Put `task_id` in the PaymentIntent metadata: if a `payment_intent.succeeded`
  webhook carries `metadata.task_id`, call `pay_complete_payment_task(task_id, true, intent_id,
  null, false)` — it is idempotent and covers a run that died after Stripe charged.
- Refunds: `refunds.create({payment_intent: payment_intent_id, amount: amount_cents})` —
  always pass the amount (it can be a partial refund).
- `stripe_customer_id` null on a charge → complete with `p_ok=false, p_retryable=false,
  p_error='No card on file'`.

### `pay_complete_payment_task(p_task_id uuid, p_ok boolean, p_intent_or_refund_id text, p_error text, p_retryable boolean) returns void`

- `p_ok = true`: charge → payment row `succeeded` with the intent id, job `balance_status` /
  `deposit_status = 'paid'`, `payment_succeeded` to the customer. Refund → payment row
  `refunded` with the refund id, `refund_issued` to the customer. `p_intent_or_refund_id`
  is required.
- `p_ok = false, p_retryable = true` — **a definite decline of this attempt** (card error,
  authentication required): payment `failed`, status `failed` on the job, `payment_failed` to
  customer and owner, next attempt 1 day later, then 2 days after that (day 3), then final
  failure (three declines in all).
- `p_ok = false, p_retryable = false` — final failure now (no card, customer gone).
- Final failure of a `deposit_visit` cancels the visit (if not started).
- **Unknown outcome** (timeout, 5xx, crash): do **not** call complete. The task stays
  `processing` and is re-claimed after 10 minutes with the same idempotency key, so Stripe
  returns the first result instead of charging twice.
- Safe to call with `(task, true, pi, null, false)` in every state (webhook with
  `metadata.task_id`): a `processing` task is completed; a finished task with the same
  intent is a no-op; a charge that succeeds after the job was cancelled (or after the owner
  marked it paid offline) is recorded and a full refund of it is queued automatically; a
  finished task reported with a **different** intent is a second charge and is queued for a
  full refund.
- A task whose job was deleted meanwhile (account deletion) still exists: `(task, true, pi)`
  records the charge on the task and queues its full refund; a failure leaves it `failed` on
  the owner's `unpaid_detached` list. It never raises `Payment task not found` for that.
- A finished clean never keeps more than its price: when a visit deposit succeeds after the
  price was approved below it, the excess is queued as a refund of that intent automatically.
- A failure is applied only to a `processing` task, so a decline can never be applied twice
  (not by a repeated call, not by `pay_mark_intent_result`). The id of a declined
  PaymentIntent passed in `p_intent_or_refund_id` is ignored and not stored.

### Unknown outcomes (parked tasks)

A task still `processing` 23 hours after its attempt started becomes `failed` with
`outcome_unknown = true` and `last_error = 'Outcome unknown — check Stripe before retrying'`
(done by the claim and by the 5-minute cron). The attempt number is used up. The owner gets
one `payment_failed` notification ("Check a payment in Stripe"); the customer is not told.
It is listed in `owner_overview().unpaid` with `outcome_unknown: true`. From there:

- `owner_retry_payment` and `pay_queue_balance_retry` are **refused** (`The last charge may
  have gone through. It has to be checked in Stripe before it can be retried.`).
- `owner_resolve_unknown_payment(p_job_id uuid, p_charged boolean, p_stripe_id text default
  null)` (owner RPC): `p_charged = true` + the `pi_…` / `re_…` id from Stripe records it as
  paid / refunded; `p_charged = false` queues a **new attempt with a new idempotency key**.
- `owner_mark_paid_offline` also closes it.
- A late `pay_complete_payment_task(task, true, …)` still records the money; if the owner had
  retried and both charges went through, the second one reported is refunded automatically.
- A parked refund with no job (unbooked payment) has no RPC: the owner refunds it in Stripe.

### Hand-off

`select private.set_payments_config('https://<app>/api/payments/run', '<PAYMENTS_SECRET>');`
(SQL editor; both null switches it off). The database POSTs `{}` with header
`x-payments-secret` through pg_net when a task is queued and from pg_cron every 5 minutes
(`clearsweep-payments-flush`) while something is due. No config or no pg_net → no-op.

## Webhook helpers

- `pay_record_stripe_event(p_id text, p_type text) returns boolean` — true the first time,
  false for a duplicate (answer 200 and stop).
- `pay_forget_stripe_event(p_id text) returns void` — call when handling failed and you are
  about to answer 5xx, so Stripe's retry is processed.
- `pay_payment_by_intent(p_intent_id text) returns jsonb` — null when unknown, else
  `{ "type": "checkout", "request_id", "user_id", "status", "job_id", "deposit_cents",
  "superseded": false }` (a checkout session's intent; `superseded: true` = an older intent of
  that session — still call `pay_finalize_checkout`, which answers `amount_mismatch` and
  queues the refund) or `{ "type": "payment", "payment_id", "job_id", "customer_id", "kind",
  "status", "amount_cents", "task_id" }`.
- `pay_mark_intent_result(p_intent_id text, p_ok boolean, p_error text) returns void` — for an
  intent already recorded on a balance / visit payment: applies the same result as
  `pay_complete_payment_task` (never downgrades a succeeded payment; unknown intent → no-op).
  For checkout intents use `pay_finalize_checkout` on success; a failed checkout payment needs
  no call.

## Cards and customers

- `pay_customer(p_user uuid) returns jsonb` — `{ "user_id", "email", "full_name", "role",
  "stripe_customer_id", "card_brand", "card_last4", "card_consent_at", "payments_mode",
  "live" }` (null for an unknown user).
- `pay_set_customer(p_user uuid, p_stripe_customer_id text) returns text` — stores the Stripe
  customer if none is stored and returns the stored id (use the returned one).
- `pay_set_card(p_user uuid, p_brand text, p_last4 text, p_consent boolean default false)
  returns void` — card on file; `p_consent = true` also records `card_consent_at` (pass it
  only when the consent line was shown and ticked, e.g. "Update card").
- `pay_queue_balance_retry(p_user uuid, p_job_id uuid) returns void` — the customer's own job
  with a failed balance or visit deposit: retried now. `Not your job` / `Nothing to retry`.
  **At most 3 per clean in 24 hours**; the next one raises `That's the limit for today. Please
  contact BrightClean and we'll sort it out.` (P0001 — show it). Refused while the job is
  `'checking'`. The owner's `owner_retry_payment` is not limited.

## Owner RPCs (client, `authenticated`, owner-checked)

- `owner_retry_payment(p_job_id uuid) returns void` — re-queues a failed balance / visit deposit
  (`Nothing to retry` otherwise; refused for a parked task, see "Unknown outcomes").
- `owner_write_off_payment(p_task_id uuid) returns void` — closes an entry of
  `owner_overview().unpaid_detached`. Errors: `This charge is still with Stripe. It can be
  written off once its result is known.` (a `processing` entry), `Nothing to write off`.
- `owner_payment_notes(p_job_id uuid) returns table (payment_id uuid, note text, created_at
  timestamptz)` — the owner's own "paid offline" notes for a clean, oldest first (empty when
  there are none; `Owners only` for anybody else). Join to the payment rows by `payment_id`.
- `owner_resolve_unknown_payment(p_job_id uuid, p_charged boolean, p_stripe_id text default null)
  returns void` — see "Unknown outcomes". Errors: `Nothing to resolve on this clean`,
  `Say whether Stripe shows the payment`, `Enter the payment id from Stripe (it starts with pi_ or re_)`.
- `owner_mark_paid_offline(p_job_id uuid, p_note text) returns void` — cancels the open task,
  records a succeeded `adjustment` payment for the amount owed (`method_label = 'Paid
  offline'`, `note`), clears `failed`. Errors: `Nothing is owed on this clean`,
  `A charge is in progress. Try again in a few minutes.`

## Who can read `payments`

The customer (own rows) and the owner (all). A cleaner reads the rows of their own jobs only
when the job is `payments_mode = 'simulated'` (exactly as before phase 3); for card-paid jobs
a cleaner gets **no payment rows** — decline messages, Stripe ids and owner notes never reach
crew. `PaymentHistory` on a crew screen is simply empty for those jobs.

## Account or job deletion

Handled before any cascade runs (so it does not depend on trigger order):

- deposit paid by card on a booking that has **not started** (`open` / `accepted`) → a full
  refund is queued (a clean already under way keeps its deposit);
- a checkout that was marked `paid` but never booked → refund queued;
- a refund not yet sent → kept and still sent;
- a charge that is with Stripe at that moment, **or whose outcome is unknown** (parked) → kept,
  whatever the state of the clean; if it succeeded it is recorded and refunded in full;
- an unpaid balance / visit deposit of a **completed** clean → kept as `failed` on
  `owner_overview().unpaid_detached`, owner notified once; it can only be written off (there
  is no card or customer left to charge);
- charges for work that will not happen, and finished tasks → removed.

## Plan visits

In card mode `generate_recurring_visits()` takes the visit's address and coordinates — and so
its travel fee and the service-area check — from the customer's **baseline job** (the address
the server confirmed at that checkout), not from `profiles.address / lat / lng`, which the
customer can edit. A customer who moves needs the owner to book a new baseline. Simulated
mode still reads the profile, exactly as before (the existing suites depend on it).

## Going from test keys to live keys

Stripe test mode and live mode share nothing: a `cus_…`, a saved card or a `pi_…` made with
test keys does not exist for the live keys. Before the live keys go into the app:

```sql
select private.set_payments_mode('simulated');          -- stop new card bookings
select private.clear_stripe_state();                    -- SQL editor only
-- refused if card payments or waiting payment tasks are on record; when they are all
-- test-mode data:
select private.clear_stripe_state('CLEAR TEST DATA');
-- put the live keys + live webhook secret in the app, then:
select private.set_payments_mode('stripe');
```

It also refuses (without the confirmation) while a checkout is `paid` and not yet booked.
It deletes every stored Stripe customer id, card brand / last four / consent, webhook id and
every checkout session that is not booked, and returns the counts. With `'CLEAR TEST DATA'`
it also cancels every waiting payment task (their intents cannot be charged or refunded with
live keys), marks their pending payments cancelled and clears `due / failed / checking` on
the jobs. Jobs and payment rows are never deleted. Customers then re-enter a card at their
next checkout or under "Update card"; plan visits wait (`card_needed`) until they do.

## Amounts sent to Stripe are never rewritten

A task that is `processing` or parked (`outcome_unknown`) keeps the amount Stripe was asked
for, whatever happens to the price meanwhile. When it is resolved as charged (late success, or
`owner_resolve_unknown_payment(job, true, 'pi_…')`) that amount is recorded and anything
above what the finished clean owes is refunded automatically. A waiting charge that is
certainly not with Stripe (queued, or failed after a decline) is lowered to what is still
owed when the clean is approved and again just before each new attempt is handed out, so a
retry never asks for more than the price.

## Small amounts

Stripe will not charge under 50 cents. A balance, visit deposit or checkout deposit below
that is **waived**: no task, the status goes to `'paid'`, and the receipt carries a
`cancelled` row labelled `Waived (under $0.50)`. Refunds have no minimum.

## Known limits

- **No forfeit before a visit deposit is collected.** A late cancellation or no-show on a plan
  visit whose deposit is still `due` / `failed` costs the customer nothing; it is recorded as
  a `Not collected` forfeit row and listed in `owner_overview().uncollected_forfeits`.
- Baselines booked while the database was simulated carry the address the browser sent then.
- A refund made by hand in the Stripe dashboard is not mirrored here.
- A parked refund with no job, and anything on `unpaid_detached`, has no retry: Stripe
  dashboard or write-off.

## Tables (no client access; service role should prefer the functions)

`checkout_sessions`, `payment_tasks`, `stripe_events` (public, RLS on, no policies, no grants
to `anon` / `authenticated`), `private.stripe_customers`, `private.payments_config`.

## Deviations from the phase 3 spec (read these)

1. **Route functions are `public.pay_*`, not `private.*`** (PostgREST exposes only `public`);
   `set_payments_mode` / `set_payments_config` stay in `private`.
2. **No `profiles.stripe_customer_id`.** `select *` fails in Postgres when one column is not
   granted, and the app reads profiles with `select("*")`, so the id is in
   `private.stripe_customers`; read it with `pay_customer` / `pay_prepare_checkout`.
3. **The complete route must not refund.** When `pay_finalize_checkout` answers
   `quote_changed` or `amount_mismatch` the refund is already queued as a payment task
   (durable even if the route dies); just drain tasks. `quote_changed` also covers every
   other refusal to book (slot passed, no longer serviceable); `reason` has the message.
4. **A closed checkout needs a new request id** (`CS006` from `pay_prepare_checkout`). After
   any 409 the wizard mints a new `request_id`; with the old one Stripe would hand back the
   already-refunded PaymentIntent.
5. **`p_payload` must carry `consent: true` and the three `p_expected_*` figures.**
6. **`p_retryable` means "declined, retry on the schedule"**; an unknown outcome is reported by
   *not* calling `pay_complete_payment_task` (see above). Idempotency keys come from the claim.
7. **Refund tasks can exist without a job** (`job_id: null`, `checkout_session_id` set): a
   payment that never became a booking. Always pass `amount_cents` to `refunds.create`.
8. **`finalize_job` / `review_job` still return `balance_charged`**; for a card job it is the
   amount now *due* (`jobs.balance_status = 'due'`), not yet charged.
9. **`pay_set_card` has a fourth argument `p_consent`** (default false) and there are four
   extra helpers: `pay_checkout`, `pay_customer`, `pay_set_customer`, `pay_forget_stripe_event`;
   plus one extra owner RPC, `owner_resolve_unknown_payment`.
10. **An expired checkout session that was paid is still booked** when the booking is still
    valid; expiry only blocks `pay_attach_checkout_intent`.
11. **A plan visit whose deposit was never collected** is cancelled with nothing recorded (no
    refund, no forfeit), whatever the cancellation window says; a deposit still unpaid when
    the visit is approved stays on the owner's unpaid list (retry / mark paid offline).
12. **Mode is per job** (`jobs.payments_mode`): jobs booked while simulated are settled the
    simulated way even after the switch.
13. **`pay_mark_intent_result` is a safety net only**: a balance / visit payment row gets its
    intent id when `pay_complete_payment_task` succeeds, so use `metadata.task_id` (above)
    for webhook-driven completion.
14. **Crew cannot read payment rows of card-paid jobs** (see "Who can read `payments`").
15. **Recurring visits need consent and a Stripe customer, not card digits** (a wallet payment
    leaves `card_last4` null).
16. **Refund tasks outlive the customer's account**: `payment_tasks.job_id` / `customer_id`
    become null; the refund is still claimed and paid.
17. **Not mirrored:** a refund made by hand in the Stripe dashboard (`charge.refunded`) writes
    nothing here; there is no `pay_record_refund`.
18. **Call `pay_mark_checkout_paid` before `pay_finalize_checkout`** (new, optional but it is
    what makes stuck money visible and self-healing).
19. **`deposit_cents` can be 0 while `deposit` is not** (under 50 cents → SetupIntent).
20. **`'checking'`** is a fourth value of `jobs.balance_status` / `deposit_status`, and of
    `unpaid[].status`.
21. **`payments.note` does not exist**; owner notes are in `payment_owner_notes` (owner-only).
22. **New owner RPC `owner_write_off_payment(task_id)`** and overview keys `unpaid_detached`,
    `uncollected_forfeits`.
23. **Customer retries are capped** at 3 per clean per 24 h.
24. **`pay_checkout` returns `superseded_intent_ids`**; **`pay_mark_checkout_paid` /
    `pay_finalize_checkout` take the amount Stripe still holds**; a `paid` session older than
    24 h is refunded by the sweep, not booked.
25. **`unpaid_detached[].can_write_off`**, and the owner read function
    `owner_payment_notes(job_id)`.
