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
- Events — exactly these eight:
  - `payment_intent.succeeded` — books a paid checkout the browser never finished; records a balance.
  - `payment_intent.payment_failed` — records a failed balance that was still waiting.
  - `setup_intent.succeeded` — $0 checkouts and "Update card".
  - `charge.refunded` — acknowledged (refunds are recorded when the app sends them).
  - `charge.dispute.created` — a customer disputed a charge with their bank (also emailed to you by Stripe).
  - `refund.failed`, `refund.updated`, `charge.refund.updated` — a refund that bounced after it was sent.
    Disputes and bounced refunds are only written to the server log (`payments: webhook: …`): the app
    records nothing and changes no job for them. **Watch the Stripe dashboard (and Stripe's emails)
    for disputes** and answer them there; a bounced refund has to be re-sent from the dashboard.
- Open the endpoint → **Reveal signing secret** → put it in `STRIPE_WEBHOOK_SECRET` → redeploy.
  (The secret printed by `stripe listen` is a different one, for local use only.)

## 2a. Cards only: switch Link off (required)

**Why this is needed.** The app asks Stripe for cards only on every payment and saved card
(`allowed_payment_method_types: ["card"]` on the server, `allowedPaymentMethodTypes: ["card"]` in
the form). That is not enough on its own: in a card integration **Link is part of `card`**
(Stripe: "To include Link in a card integration, pass `card` in the
`allowed_payment_method_types` parameter"), and Link is switched on for new accounts. With Link
come the things seen in the first live test on 2026-12-03: the **Bank** tab (Link's "Instant
Bank Payments", enabled automatically with Link, with Stripe's own cash-back badge such as
"$5 back") and the **"Secure, fast checkout with Link"** box. A payment made that way arrives
as a payment method of type `card` with wallet `link` (a bank account even shows as brand `link`,
last four `0000`), so nothing on the server can tell it apart beforehand.

**What the code does (0.7.0).** Every card form is created with
`wallets: { link: "never", applePay: "never", googlePay: "never" }` — Stripe.js's documented switch
for hiding Link and the two wallets in the Payment Element. The server also refuses to put a Link
payment method on file through "Update card", never offers one as the "card on file" at checkout,
and writes `payments: complete: paid through Link, not a typed card` to the log if a checkout
was nevertheless paid through Link (that booking stands; the money is real).

**What you must do in the dashboard** (in the same mode you are testing — test/sandbox now, and
again in live mode before going live; the two have separate settings):

1. Stripe dashboard → **Settings → Payments → Payment methods**
   (`https://dashboard.stripe.com/settings/payment_methods`; test mode:
   `https://dashboard.stripe.com/test/settings/payment_methods`).
2. If the page shows more than one **configuration**, do this for each of them (Stripe: Link is
   switched per payment method configuration).
3. Under **Wallets**, find **Link** and turn it **off**. This is the only switch for the Bank tab
   too: Stripe documents no way to keep Link but drop Instant Bank Payments.
4. Leave **Cards** on. Apple Pay and Google Pay may stay as they are (the form hides them).
5. Optional, only matters while Link is on: **Settings → Link**
   (`https://dashboard.stripe.com/settings/link`) has the switch for showing cash-back offers.
6. Wait a few minutes (Stripe says the change can take that long), then hard-reload the checkout.

**Check** (this has not been verified by the developer against a real account — please look):
open the checkout sheet and "Update card". Each must show **only** card number, expiry, CVC and
ZIP/country: no tabs, no "Bank", no "$5 back", no Link box, no Apple Pay / Google Pay button.
If a tab or the Link box is still there with Link off in the dashboard, send a screenshot to the
developer together with the mode (test/live) you were in.

Doc pages this is based on: `docs.stripe.com/payments/link/link-payment-integrations`,
`docs.stripe.com/payments/link/instant-bank-payments`, `docs.stripe.com/payments/link/link-payment-methods`,
`docs.stripe.com/payments/link/checkout-link` (disabling), `docs.stripe.com/js` (Payment Element `wallets`).

## 3. Database (Supabase SQL editor)

```sql
select private.set_payments_mode('stripe');
select private.set_payments_config('https://<your-app-domain>/api/payments/run', '<PAYMENTS_SECRET>');
```

## 4. First: one $1 test payment, end to end

No request from this app has reached Stripe's real API yet — everything so far was checked against
Stripe's documentation and a stand-in. So before anything else, prove the wiring with the smallest
real test payment:

1. In the owner pricing screen set up (or pick) the cheapest clean so that the deposit is at least
   **$1.00** (Stripe refuses card charges under $0.50).
2. As a test customer book it with `4242 4242 4242 4242` and pay the deposit.
3. Check all of these before going on:
   - the app shows the job page (not an error);
   - Stripe → Payments shows **one** succeeded payment for exactly that deposit, payment method "card";
   - Stripe → Developers → Logs shows `POST /v1/payment_intents` with status **200** (a **400** here
     means Stripe rejected the request itself — stop and send the log line's error code to the developer);
   - Stripe → Webhooks → your endpoint → Event deliveries shows `payment_intent.succeeded` → **200**.
4. Approve that clean (step 6) and check the balance charge also appears as a second `200`
   `POST /v1/payment_intents` — that is the off-session request, the other one never exercised for real.
   Open it in Stripe's log: the request should show `off_session: true`,
   `allowed_payment_method_types: ["card"]` and
   `payment_method_options.card.stored_credential_usage: "unscheduled"` (how the charge is declared
   to the card network; plan-visit deposits use the same value).

## 5. The four test cards

Any future expiry, any CVC, any ZIP. Use a fresh customer account (or a new booking) for each.

| # | Card | Do this | Expect |
| --- | --- | --- | --- |
| 1 | `4242 4242 4242 4242` | Book a clean, tick the authorisation box, pay the deposit | Job page opens; receipt shows the deposit **paid**; account menu shows "visa •••• 4242". Stripe → Payments: one succeeded payment for exactly the deposit; Customers: one customer with the card saved. |
| 2 | `4000 0025 0000 3155` | Same | A 3-D Secure window appears → **Complete** → booked as in 1. Choose **Fail** instead → Stripe's error shows, nothing is booked, nothing is charged. |
| 3 | `4000 0000 0000 9995` | Same | "Your card has insufficient funds." No job, no payment. Retry with 4242 on the same screen → booked once. |
| 4 | `4000 0000 0000 0341` | Pay the deposit (succeeds, card is saved), then finish the clean and approve it | The balance charge **fails**: job shows balance **failed** with "Update card and retry", customer and owner get a "payment failed" notification. Update the card to 4242, press retry → balance **paid**. |

## 5a. Card on file at checkout, and "Remove card"

Use the customer from row 1 (visa •••• 4242 on file) once that clean is finished and paid.

| # | Do this | Expect |
| --- | --- | --- |
| 1 | Book another clean. At checkout "Pay with Visa •••• 4242" is preselected and there is **no card form**. Tick the box, pay. | Booked. Stripe → Payments: one payment for exactly the deposit on the same customer. In Developers → Logs the confirm request (`POST /v1/payment_intents/pi_…/confirm`) shows `payment_method: pm_…` and `use_stripe_sdk: true`, and **no** `off_session`. |
| 2 | Save `4000 0027 6000 3184` (always asks for 3-D Secure) with "Update card", then book and pay with the card on file. | Stripe's bank-check window opens on the page → **Complete** → booked. **Fail** → "Your bank didn't approve that payment…", the card form appears on the same screen, nothing is charged; pay with 4242 there → booked once. |
| 3 | Save `4000 0000 0000 0341` (attaches, then declines when charged) with "Update card", then pay with the card on file. | The bank's decline sentence, then the card form on the same screen. Pay with 4242 → booked once; the account menu now shows visa •••• 4242 and Stripe → Customers shows **one** card (the 0341 card is gone). |
| 4 | At checkout choose "Use a different card" and pay with `5555 5555 5555 4444`. | Booked; card on file is now Mastercard •••• 4444; Stripe → Customers shows only that card. |
| 5 | Account menu → **Remove card** while that clean is still open. | Refused with the reason ("You have a clean booked…"). Nothing changes in Stripe. |
| 6 | Finish and pay that clean (or cancel it), then **Remove card** → confirm. | "Your card was removed." Account menu: "No card on file". Stripe → Customers → that customer: **no payment methods** (the customer itself stays). The next checkout shows the card form only. |
| 7 | With a card on file, delete the card in Stripe (Customers → the customer → payment method → ⋯ → Delete), then pay with the card on file in the app. | "Your saved card can't be used for this payment. Enter a card to continue." with the card form; nothing charged; paying with a typed card books once. |

## 6. Balance charge and refund

- **Balance:** on a job booked with card 1, crew completes the clean, customer approves the
  walk-through. Within about a minute (at most 5) the receipt shows the balance **paid** and Stripe
  → Payments shows a second payment for the balance on the same customer.
- **Refund:** book with card 1 and cancel inside the free-cancellation window. The receipt shows
  **Refunded**; in Stripe the deposit payment shows a refund for the same amount.
- **Lost browser:** start a booking with card 1 and close the tab the moment you press Pay. Reopen
  the app: the job exists (the webhook booked it), and there is exactly one payment in Stripe.
- **Double tap / refresh:** press Pay twice, or refresh during payment: still one job, one payment.

## 7. Going from test keys to live keys

Test-mode customers, cards and payments do not exist in live mode, so the ids saved while testing
must be cleared before the first real booking. In this order:

1. Finish or cancel every test booking, and make sure `payment_tasks` has nothing `queued` or `processing`.
2. Supabase SQL editor: `select private.clear_stripe_state();` (forgets test customers, saved-card
   labels and open checkouts; real bookings made later are not affected).
3. Stripe dashboard → switch to **Live mode** → Developers → API keys. In Vercel replace
   `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (`pk_live_…`) and `STRIPE_SECRET_KEY` (`sk_live_…`).
4. Live mode → Developers → Webhooks → add the endpoint again (same URL, same API version, the same
   eight events). Copy its **live** signing secret into `STRIPE_WEBHOOK_SECRET`. The test endpoint's
   secret does not work for live events.
5. Redeploy. `PAYMENTS_SECRET` and `GEOCODE_SIGNING_SECRET` stay as they are.
6. Make one real booking with your own card and cancel it inside the free window: the deposit and
   its refund should both appear under live Payments, and every webhook delivery should be `200`.

## 8. Where to look in Stripe

- **Payments** — every deposit and balance; open one to see its refunds and the metadata
  (`checkout_session`, or `task_id` / `job` / `kind` / `attempt` — `attempt` is the database's key for
  that one charge attempt).
- **Customers** — one per ClearSweep customer, with the saved card (the default payment method).
  There is never more than one card: saving or paying with a new card detaches the old one, and
  "Remove card" detaches it.
- **Developers → Webhooks → your endpoint → Event deliveries** — every delivery should be `200`.
  A `400` means the signing secret is wrong; a `500` is retried by Stripe automatically.
- **Developers → Logs** — every API request the app made, with its idempotency key. Filter by
  status to find failures.

If something is stuck: Supabase table `payment_tasks` shows what is queued / processing / failed and
`last_error`; the owner overview lists unpaid balances with **Retry** and **Mark paid offline**.
