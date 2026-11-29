# Phase 3 — what the payment routes need from the database (owner: payments API engineer)

Written against `phase3-db-interface.md` (DB worktree) as re-read after DB commit 0515b4b. Every database call
the routes make lives in `src/lib/payments/db.ts`; names and shapes can be changed there only.

## Used exactly as documented
`pay_checkout`, `pay_prepare_checkout`, `pay_attach_checkout_intent`, `pay_finalize_checkout`,
`pay_claim_payment_tasks`, `pay_complete_payment_task`, `pay_record_stripe_event`,
`pay_forget_stripe_event`, `pay_payment_by_intent`, `pay_mark_intent_result`, `pay_customer`,
`pay_set_customer`, `pay_set_card`, `pay_queue_balance_retry`.

## Resolved by DB commit f92c660 (interface doc re-read; nothing outstanding)
- `pay_checkout(p_user, p_request_id)` exists and is what `/api/checkout/complete` uses
  (`null` → 404; `booked` → the job; a closed session with no intent → 409 `CS006`; `open`, `paid`,
  `expired` and `failed` with an intent → decided by Stripe's state + `pay_finalize_checkout`).
- Attach may replace an intent; finalize takes a null card brand / last4 (passed as null, no
  placeholder values).
- Claim rows may have `customer_id`, `stripe_customer_id` and `job_id` null on a refund: the refund
  needs only `payment_intent_id`, `amount_cents` and `idempotency_key` and is still sent.
- Tasks are claimed one at a time (`pay_claim_payment_tasks(1)`, at most 20, inside 45 s), so no
  claimed task is ever left un-attempted.
- Idempotency keys are used verbatim from the claim. The runner never builds one: a task that
  arrives without a key is completed `(false, retryable=false)` and nothing is sent to Stripe.
- Unknown outcomes: the runner records nothing and makes no second attempt in the same run. The
  database re-issues the task with the same key for up to 23 h and then parks it for the owner.
- `(false, retryable=true)` for every definite decline including `authentication_required`.
- Webhook: `payment_intent.succeeded` with `metadata.task_id` and no known payment row →
  `pay_complete_payment_task(task_id, true, pi, null, false)`. `payment_failed` → only
  `pay_mark_intent_result` for a payment row still `pending`. `charge.refunded` → acknowledged, not
  mirrored (deviation 17).
- The saved card is the Stripe customer's `invoice_settings.default_payment_method`.

## Stripe metadata written by the routes
- Checkout PaymentIntent / SetupIntent: `{checkout_session: <request id>, user: <uuid>}`.
- Task PaymentIntent: `{task_id: <task id>, job: <job id>, kind: balance|deposit_visit}`; refund: `{task_id}`.
- "Update card" SetupIntent: `{user: <uuid>, purpose: 'card_update', consent: '1'|'0'}`.

## Asked of the database after the phase 3 review (nothing blocks; each has a safe fallback today)
1. **Refund amount on `amount_mismatch` / `quote_changed`** must be the `p_amount_cents` the route
   passed (what Stripe still holds: `amount_received − amount_refunded`), not the session's deposit
   — otherwise a payment that was partly refunded by hand is over-refunded (Stripe would refuse).
2. **`pay_record_dispute(p_intent_id text, p_dispute_id text, p_amount_cents int)`** for
   `charge.dispute.created`. Today: logged (`payments: webhook: dispute opened (pi_…)`), 200.
3. **`pay_refund_failed(p_refund_id text, p_reason text)`** for `refund.failed` / `refund.updated` /
   `charge.refund.updated` with `status: failed` — the payment row says `refunded` but the money
   came back to BrightClean. Today: logged, 200.
4. **A paid intent the database refuses with a plain error** (`Checkout not found` from
   `pay_finalize_checkout`): the webhook now answers 500 after `pay_forget_stripe_event`, so Stripe
   retries for up to 3 days and then stops. A way to settle it for good would be
   `pay_queue_orphan_refund(p_intent_id text, p_amount_cents int)`.
5. `clear_stripe_state()`: the checklist calls it as `select private.clear_stripe_state();` —
   correct the schema there if it lands elsewhere.
6. Retry cap: `/api/payments/retry` shows any `P0001` message from `pay_queue_balance_retry` word
   for word (409 `rejected`); only `Not your job` becomes 404.

## After DB commit 5e2197d
- `pay_mark_checkout_paid` is called (own call, same five values) immediately before every
  `pay_finalize_checkout` — complete route, start's resume path and webhook. A failing mark is logged
  and finalize is still tried. Because a `paid` session answers `pay_prepare_checkout` with `CS006`,
  start checks `pay_checkout` on `CS006` and finishes a `paid` checkout instead of sending the
  customer to pay again.
- Confirmed in the migration: both refund branches of `pay_finalize_checkout` call
  `private.refund_unbooked(s.id, s.customer_id, p_intent_id, p_amount_cents)` — the amount the route
  passed (what Stripe still holds), not the session deposit. Ask 1 above is satisfied.
- No `pay_record_dispute` / `pay_refund_failed`: those events stay logged + 200.

## After the verifier's pass (58692c2)
- **`pay_checkout` → `superseded_intent_ids` (text[])**: read defensively (absent → empty). Until it
  exists, a customer who paid an intent that was then replaced still hears `payment_incomplete` from
  `/api/checkout/complete` (the refund itself is still queued by start / the webhook).
- **Finalize is now always called for a succeeded intent, with what Stripe still holds — possibly
  0** (fully refunded outside the app). Expected: `amount_mismatch`, no refund task for 0, session
  closed, never a booking. `pay_mark_checkout_paid` gets the same figure first.
- `reason` from `pay_finalize_checkout` is forwarded to the customer (409 body `reason`) unless it
  starts with "Your quote changed": keep these sentences customer-safe.
- Task PaymentIntent metadata is now `{task_id, kind, attempt: <idempotency_key>, job?}`; nothing
  in the request depends on configuration or time.
