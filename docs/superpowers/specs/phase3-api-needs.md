# Phase 3 — what the payment routes need from the database (owner: payments API engineer)

Written against `phase3-db-interface.md` (DB worktree) as re-read after DB commit 0515b4b. Every database call
the routes make lives in `src/lib/payments/db.ts`; names and shapes can be changed there only.

## Used exactly as documented
`pay_prepare_checkout`, `pay_attach_checkout_intent`, `pay_finalize_checkout`,
`pay_claim_payment_tasks`, `pay_complete_payment_task`, `pay_record_stripe_event`,
`pay_forget_stripe_event`, `pay_payment_by_intent`, `pay_mark_intent_result`, `pay_customer`,
`pay_set_customer`, `pay_set_card`, `pay_queue_balance_retry`.

## MISSING — needed before `/api/checkout/complete` can work
**`pay_checkout(p_user uuid, p_request_id uuid) returns jsonb`** — the complete route only has
`{request_id}` (spec) and must find the intent to check with Stripe. Returns `null` when the request
id is unknown **or belongs to another user** (the route answers 404 for both), else
`{ "status": "open|paid|booked|expired|failed", "job_id": "… or null",
"stripe_payment_intent_id": "pi_…/seti_… or null", "deposit_cents": 4500 }`.
Read-only. (Until it exists `complete` answers 502.)

## Assumptions to confirm
1. Errors: user-facing `raise exception` arrives as PostgREST `{code: 'P0001' | 'CS00x', message}`.
   The routes show `message` for `P0001`/`CS…` only; anything else becomes a generic 502/500.
   `Checkout not found` and `Not your job` → 404; `CS006` → 409 `CS006`; `CS007` → 409 (retry start).
2. `pay_attach_checkout_intent` may **replace** the session's intent with another one for the same
   deposit (start does this when the stored intent was cancelled in Stripe).
3. `pay_finalize_checkout` accepts `p_card_brand` / `p_card_last4` = null (wallets, or Stripe did not
   say). `p_amount_cents` = `amount_received` (0 for a SetupIntent).
4. Tasks are claimed **one at a time** (`pay_claim_payment_tasks(1)`, up to 20 times, 45 s budget),
   so nothing claimed is ever left un-attempted — no release function is needed.
5. `pay_complete_payment_task` semantics as documented: `(false, retryable=true)` for a definite
   decline **including `authentication_required`** (customer told to update the card; +1 day / +3
   days); `(false, false)` for no card / customer or card gone / nothing to refund / refund refused;
   **not called at all** for unknown outcomes (timeout, 5xx, rate limit, bad Stripe key, idempotency
   conflict) — the 10-minute re-claim with the same key replays Stripe's first answer. Note Stripe
   may forget idempotency keys after 24 h: do not re-claim a `processing` task older than ~23 h
   automatically; flag it for the owner instead.
   On a decline `p_intent_or_refund_id` is the failed PaymentIntent id when Stripe gave one.
6. Webhook `payment_intent.succeeded` for an intent `pay_payment_by_intent` does not know but whose
   metadata carries `task_id` (the runner died between Stripe and the database): the route calls
   `pay_complete_payment_task(task, true, pi, null, false)`. Must be safe for a `processing` or
   finished task.
7. Webhook `payment_intent.payment_failed` only calls `pay_mark_intent_result(pi, false, msg)` when
   `pay_payment_by_intent` says `type: 'payment'` **and `status: 'pending'`**, so a decline the
   runner already recorded is never applied twice.
8. `charge.refunded`: acknowledged, no database write. Refunds queued by the database are recorded
   by the runner; a refund made by hand in the Stripe dashboard is **not** mirrored (would need
   e.g. `pay_record_refund(p_intent_id, p_amount_refunded_cents)`).
9. The saved card (PaymentMethod id) is not stored in the database: it is the Stripe customer's
   `invoice_settings.default_payment_method`, set at finalize / card update.

## Stripe metadata written by the routes
- Checkout PaymentIntent / SetupIntent: `{checkout_session: <request id>, user: <uuid>}`.
- Task PaymentIntent: `{task_id: <task id>, job: <job id>, kind: balance|deposit_visit}`; refund: `{task_id}`.
- "Update card" SetupIntent: `{user: <uuid>, purpose: 'card_update', consent: '1'|'0'}`.
