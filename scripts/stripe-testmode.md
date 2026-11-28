# Stripe TEST mode checklist (phase 3)

Everything here uses Stripe's test mode: no real card is charged. Do it on the preview/staging
deployment whose database has `payments_mode = 'stripe'`.

## 1. Keys (Stripe dashboard → switch to **Test mode / Sandbox** → Developers → API keys)

| Vercel environment variable | Where it comes from |
| --- | --- |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Publishable key, starts `pk_test_` |
| `STRIPE_SECRET_KEY` | Secret key, starts `sk_test_` (server only — never `NEXT_PUBLIC_`) |
| `STRIPE_WEBHOOK_SECRET` | Step 2, starts `whsec_` |
| `PAYMENTS_SECRET` | Make one up: `openssl rand -hex 32` |
| `GEOCODE_SIGNING_SECRET` | Make one up: `openssl rand -hex 32` |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project settings → API (already set for notifications) |

Redeploy after adding them. Until all are present the payment routes answer 503 and the wizard
says "Online booking is being set up".

## 2. Webhook (Developers → Webhooks → Add destination / endpoint)

- URL: `https://<your-app-domain>/api/stripe/webhook`
- API version: **2026-11-18.endive** (the version the app is pinned to).
- Events — exactly these four:
  `payment_intent.succeeded`, `payment_intent.payment_failed`, `setup_intent.succeeded`, `charge.refunded`
- Open the endpoint → **Reveal signing secret** → put it in `STRIPE_WEBHOOK_SECRET` → redeploy.
  (The secret printed by `stripe listen` is a different one, for local use only.)

Also: Settings → Payments → Payment methods → for the pilot leave **Cards** on and turn **Link**
and everything else off, so the saved payment method is always a card.

## 3. Database (Supabase SQL editor)

```sql
select private.set_payments_mode('stripe');
select private.set_payments_config('https://<your-app-domain>/api/payments/run', '<PAYMENTS_SECRET>');
```

## 4. The four test cards

Any future expiry, any CVC, any ZIP. Use a fresh customer account (or a new booking) for each.

| # | Card | Do this | Expect |
| --- | --- | --- | --- |
| 1 | `4242 4242 4242 4242` | Book a clean, tick the authorisation box, pay the deposit | Job page opens; receipt shows the deposit **paid**; account menu shows "visa •••• 4242". Stripe → Payments: one succeeded payment for exactly the deposit; Customers: one customer with the card saved. |
| 2 | `4000 0025 0000 3155` | Same | A 3-D Secure window appears → **Complete** → booked as in 1. Choose **Fail** instead → Stripe's error shows, nothing is booked, nothing is charged. |
| 3 | `4000 0000 0000 9995` | Same | "Your card has insufficient funds." No job, no payment. Retry with 4242 on the same screen → booked once. |
| 4 | `4000 0000 0000 0341` | Pay the deposit (succeeds, card is saved), then finish the clean and approve it | The balance charge **fails**: job shows balance **failed** with "Update card and retry", customer and owner get a "payment failed" notification. Update the card to 4242, press retry → balance **paid**. |

## 5. Balance charge and refund

- **Balance:** on a job booked with card 1, crew completes the clean, customer approves the
  walk-through. Within about a minute (at most 5) the receipt shows the balance **paid** and Stripe
  → Payments shows a second payment for the balance on the same customer.
- **Refund:** book with card 1 and cancel inside the free-cancellation window. The receipt shows
  **Refunded**; in Stripe the deposit payment shows a refund for the same amount.
- **Lost browser:** start a booking with card 1 and close the tab the moment you press Pay. Reopen
  the app: the job exists (the webhook booked it), and there is exactly one payment in Stripe.
- **Double tap / refresh:** press Pay twice, or refresh during payment: still one job, one payment.

## 6. Where to look in Stripe

- **Payments** — every deposit and balance; open one to see its refunds and the metadata
  (`checkout_session`, or `task_id` / `job` / `kind`).
- **Customers** — one per ClearSweep customer, with the saved card (the default payment method).
- **Developers → Webhooks → your endpoint → Event deliveries** — every delivery should be `200`.
  A `400` means the signing secret is wrong; a `500` is retried by Stripe automatically.
- **Developers → Logs** — every API request the app made, with its idempotency key. Filter by
  status to find failures.

If something is stuck: Supabase table `payment_tasks` shows what is queued / processing / failed and
`last_error`; the owner overview lists unpaid balances with **Retry** and **Mark paid offline**.
