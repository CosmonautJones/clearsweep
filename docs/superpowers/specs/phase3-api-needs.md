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
