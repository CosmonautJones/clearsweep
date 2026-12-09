# ClearSweep database (v0.7.1)

Apply the SQL files in `migrations/` in timestamp order. The demo and production run the same
migrations in separate Supabase projects; a production database is then finalised with
`go_live()` (see [Production setup](#production-setup)).

| File | Purpose |
| --- | --- |
| `20261127000001_schema.sql` | Tables, indexes, RLS, helper functions, triggers, realtime, `job-photos` bucket |
| `20261127000002_rpcs.sql` | Booking / job-lifecycle RPCs and grants |
| `20261127000003_demo_users_and_seed.sql` | Demo auth users, `reset_demo()`, initial seed |
| `20261127000004_lock_trigger_fn.sql` | Revokes execute on trigger functions |
| `20261127000005_payments_realtime_and_free_clean_scope.sql` | Payments realtime + no scope changes on credit-redeemed cleans |
| `20261127000006_reset_demo_v2.sql` | `reset_demo()` v2 (fixed job UUIDs, local-time windows) |
| `20261127000007_v02_schema.sql` | v0.2 schema: `rate_card`, `hubs`, `subscription_plans`, `job_photos`, owner role, job pricing / review columns, RLS |
| `20261127000008_v02_pricing_and_flow.sql` | Pricing engine (`compute_quote` / `quote_job`), booking, cancellation, checkpoints, walk-through review, auto-approve cron, owner tools |
| `20261127000009_v02_demo_seed.sql` | Priya + owner demo users, Ypsilanti hub, `reset_demo()` v3 |
| `20261127000010_finalize_plan_flag.sql` | Return the plan activated by baseline approval |
| `20261127000011_touchup_requires_new_after.sql` | Require a fresh after photo for flagged rooms |
| `20261128000012_booking_integrity.sql` | Retry-safe checkout, quoted cancellation terms, serialized review decisions, version-checked owner pricing |
| `20261128000013_demo_accounts.sql` | First-time customer account and demo-scoped reset |
| `20261128000014_checkout_replay_and_rate_grants.sql` | Bind checkout retries to the submitted details and require versioned owner edits |
| `20261129000015_pilot_foundation.sql` | Pilot foundation: sign-ups are always customers, invite-only crew, own-or-owner profile reads, entry notes, private photos, service area, `go_live()`, no anonymous function access |
| `20261129000016_pilot_hardening.sql` | Review fixes: photo references must be real own uploads, entry notes close when the job ends, rate-card validation, tables writable only through functions, `lock_demo_accounts()`, stricter `go_live()` |
| `20261130000017_pilot_operations.sql` | Pilot operations: owner dispatch (`assign_job`, `release_job`), reschedule / owner cancel / no-show / private owner notes, recurring visits (`set_visit_preference`, `generate_recurring_visits`), notifications (table, triggers, reminders, push subscriptions, delivery hand-off), three cron jobs |
| `20261130000018_pilot_operations_fixes.sql` | Review fixes for pilot operations: cancelled jobs close their scope requests, notification flood limit, owner in chat, arrival-window limits, push endpoint allowlist, `go_live` keeps the owner's devices |
| `20261201000019_pilot_payments.sql` | Real payments: `app_settings.payments_mode`, Stripe checkout sessions (`pay_prepare_checkout` / `pay_finalize_checkout`), payment tasks for balances, refunds and plan-visit deposits, payment statuses, card on file, owner retry / paid-offline, hand-off to `/api/payments/run`, one cron job |
| `20261203000020_polish.sql` | 0.7.0: pay with the card on file, remove card (`pay_clear_card`), owner booking horizon (`rate_card.max_days_ahead`, `horizon_check`), crew invite emails (`invite_for_email`, `invite_mark_emailed`), cleaner checks (`crew_vetting`, `owner_set_crew_vetting`, `owner_set_require_vetting`, `job_cleaner_badges`) and the optional vetting gate on accept / assign |
| `20261203000021_review_fixes.sql` | 0.7.1: owner payment alerts (`pay_alert_owner`), no new booking while a charge has failed, live-only start window (2 hours before arrival), card removal after a cancelled clean |
| `20261204000022_v08_tips_ratings_texts_fees.sql` | 0.8.0: tips (`tip_job`, `jobs.tip_amount`, payment kind `tip`), ratings (`job_reviews`, `rate_job`, `crew_rating_summary`, `rate_card.review_link`), text alerts (`profiles.sms_phone` / `sms_consent_at` / `sms_opted_out_at`, `set_sms_alerts`, `sms` channel on `visit_reminder` and `on_the_way`), "on my way" (`crew_on_the_way`, `jobs.on_the_way_at` / `eta_at`), late-cancellation fees (`rate_card.late_cancel_fee`, `jobs.late_cancel_fee`, payment kind `cancel_fee`, `owner_waive_cancel_fee`, `owner_retry_cancel_fee`), and `owner_overview` keys `cancel_fees`, `tips_30d`, `ratings` |

## Core tables

| Table | Purpose |
| --- | --- |
| `rate_card` | Single-row (`id = 1`) BrightClean pricing config: base rates, flooring / condition multipliers, travel, deposit, cancellation, rush, cleaner pay, auto-approve window. Owners edit it via `save_rate_card(p, p_expected_updated_at)`. |
| `hubs` | Crew dispatch hubs; the nearest active hub sets the travel fee. Owners edit via `upsert_hub()`. |
| `subscription_plans` | Essential / Plus / Premium plans (maintenance discount, deep-clean credits, rush discount). |
| `job_photos` | Per-room, per-checkpoint photos (`customer`, `before`, `after` stages). |
| `app_settings` | Single row; `live = true` once `go_live()` has run. Read-only for signed-in users. |
| `crew_invites` | Owner-issued crew invitations (14 days). Owner-only read; written through `invite_crew()` / `revoke_crew_invite()` / `accept_crew_invite()`. |
| `job_access` | Entry instructions (door code, lockbox, pets) per job. Readable by the job's customer, its assigned cleaner and the owner only; written through `set_job_access()`. |
| `job_owner_notes` | The owner's private note per job. Owner-only read; written through `set_owner_note()` and `report_no_show()`. |
| `notifications` | One row per person and event (`kind`, `title`, `body`, `channels`, `read_at`, `delivered_at`, `delivery_error`). A user reads their own rows (realtime); rows are written only by database triggers and `notify_due()`, marked read with `mark_notifications_read()`. |
| `push_subscriptions` | Web-push endpoints (max 10 per person). No API access at all; written through `save_push_subscription()` / `delete_push_subscription()`, read by the dispatch route with the service role. |
| `private.notify_config` | Single row: where and with which secret the database pokes the app to deliver notifications. Schema `private` is not exposed by the API. |

## Apply to a fresh project

**Supabase CLI:**

```sh
supabase link --project-ref <your-project-ref>
supabase db push
```

**Or in the dashboard:** open the SQL Editor and run each file in timestamp order through `20261201000019`.

## Cron jobs (pg_cron)

`20261127000008` enables `pg_cron`. All schedules are UTC.

| Job | Schedule | Runs | Purpose |
| --- | --- | --- | --- |
| `clearsweep-auto-approve` | `*/10 * * * *` | `public.auto_approve_due()` | Finalizes jobs left in `pending_review` past their `auto_approve_at`. |
| `clearsweep-recurring` | `0 15 * * *` | `public.generate_recurring_visits()` | Books the next maintenance visit for active subscribers with a visit preference (see below). |
| `clearsweep-notify-due` | `*/10 * * * *` | `public.notify_due()` | `review_reminder` (auto-approval ≤ 4 h away) and `visit_reminder` (accepted clean ≤ 24 h away), once each. |
| `clearsweep-notify-flush` | `*/5 * * * *` | `private.flush_notifications()` | Re-pokes the dispatch route while notifications from the last 24 h have been undelivered for over a minute. |
| `clearsweep-payments-flush` | `*/5 * * * *` | `private.flush_payments()` | Expires unpaid checkout sessions, forgets webhook ids older than 90 days, and pokes `/api/payments/run` while a payment task is due or stuck. |

| `clearsweep-rate-hits-cleanup` | `15 4 * * *` | inline `delete` | 1.9.0 (migration 30). Deletes expired rows of `private.rate_hits`, the shared rate-limit counters. |

Check them with `select jobname, schedule, command, active from cron.job;`.

## Recurring visits

A subscriber sets a weekday and an arrival window with `set_visit_preference(weekday, window, paused)` (0 = Sunday; `morning` 8–11, `midday` 11–14, `afternoon` 14–17, `evening` 17–20, America/Detroit; `null` weekday / window keeps the stored value). `generate_recurring_visits()` then books one visit at a time: the later of *last visit + the plan's `cadence_days`* (essential 28, plus 14, premium 7) and *today + 3 days*, moved forward to the preferred weekday, and only once that date is within 14 days. It skips customers who are paused, have no completed baseline, already have an upcoming maintenance visit, or are outside the service area. The job copies the home details from the profile and the rooms from the baseline job, is priced with the plan's maintenance quote (condition `light`, never a rush fee), records the deposit and is marked `jobs.auto_generated`. A cancelled auto-generated visit keeps its place in the cadence (it is not booked again the next day). The owner can run it on demand with `generate_recurring_now()`.

## Notifications delivery

In-app notifications are just rows in `notifications`; they need no configuration. Push and email are sent by the app's `POST /api/notify/dispatch` route, which the database pokes whenever notifications are written (at most once per transaction) and again from `clearsweep-notify-flush` while something is still undelivered.

1. **Enable `pg_net`** (Dashboard → Database → Extensions, or `create extension if not exists pg_net;`). Without it the hand-off is a silent no-op and only in-app notifications work; the migration itself does not need the extension.
2. **Set the app's environment variables** (all optional; a channel is skipped while its keys are missing):
   `NOTIFY_SECRET` (long random string), `SUPABASE_SERVICE_ROLE_KEY`, `APP_URL`; for web push `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`; for email `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL`; for texts (0.8) `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and either `TWILIO_MESSAGING_SERVICE_SID` (preferred, needed once the A2P 10DLC campaign is registered) or `TWILIO_FROM_NUMBER` (E.164), plus `NEXT_PUBLIC_SMS_ENABLED=true` to show customers the text opt-in. Set the Twilio keys before turning the opt-in on.
3. **Tell the database where the route is** — in the SQL Editor, with the same secret as `NOTIFY_SECRET`:

   ```sql
   select private.set_notify_config('https://<your-domain>/api/notify/dispatch', '<NOTIFY_SECRET>');
   ```

   The URL must be `https://` and the secret at least 16 characters. The request is `net.http_post(url, headers => {"x-notify-secret": <secret>}, body => '{}')`. To switch the hand-off off: `select private.set_notify_config(null, null);`. The function and the `private.notify_config` table cannot be reached through the API; the secret is stored there in plain text, so treat database access accordingly and rotate it by calling the function again.

**Photo cleanup (1.8.0).** The weekly `clearsweep-photo-cleanup` cron job (Sundays 07:30 UTC) calls the app's `POST /api/photos/cleanup` on the same address and secret as above (the `/api/notify/dispatch` URL with that last part swapped). The route asks `photo_cleanup_batch()` what is due (photos of cleans that finished more than `app_settings.photo_keep_days` ago, 180 by default, plus uploads nothing uses a week later), deletes those files through the Storage API, then calls `photo_cleanup_forget()` so screens show no photo instead of a broken one. Both functions are service-role only. To keep photos longer: `update app_settings set photo_keep_days = 365 where id = 1;` (30 to 3650). Without the notify config the job does nothing.

**Texts (0.8).** Only `visit_reminder` and `on_the_way` get the `sms` channel (the `notifications_add_sms` trigger), and only people who turned texts on under Notifications (`set_sms_alerts`, which stores the number and the consent time) are texted. Every text starts with "ClearSweep:" and ends with "Reply STOP to opt out." Twilio error 21610 (the number replied STOP) sets `profiles.sms_opted_out_at`. Twilio has no idempotency key, so a text whose send timed out is not retried; a 429 or 5xx is.

Notification text never contains entry notes, street addresses or chat text; a payout figure appears only in the cleaner's own `job_paid_out`.

## Payments

Contract for the server routes: `docs/superpowers/specs/phase3-db-interface.md`.

**Modes.** `app_settings.payments_mode` is `simulated` (the default, and the only value a demo database can hold) or `stripe`.

- `simulated` — every RPC behaves as it did before `20261201000019`: `confirm_clean` books and writes a paid deposit, approval writes the balance, cancellation writes the refund or forfeit row. No Stripe key is needed.
- `stripe` — the browser's `confirm_clean` raises `Online payment is required to book`. A booking is created only by `pay_finalize_checkout`, which the server calls after Stripe has confirmed the deposit; approval queues the balance, a refund is queued against the deposit's PaymentIntent, and plan visits are scheduled only for customers with a card on file and recorded consent (others get one `card_needed` notification).
- Each job remembers the mode it was booked in (`jobs.payments_mode`) and is finished that way, so switching modes never strands a job.

**Switching.** From the SQL Editor, after `go_live()` and after the Stripe keys are in the app's environment:

```sql
select private.set_payments_mode('stripe');     -- refused unless app_settings.live
select private.set_payments_mode('simulated');  -- back again
```

`go_live()` itself leaves the mode at `simulated` and removes any checkout sessions, payment tasks, webhook ids, Stripe customers and saved cards recorded before the switch.

**What is stored.** Never a card number, a client secret or a Stripe key. `payments` rows carry `status` (`pending`, `succeeded`, `failed`, `refunded`, `cancelled`), the PaymentIntent / Refund id, the last failure message and the attempt count; **only `succeeded` rows are money that arrived**, and every total shown to a user must count only those. `profiles` carries the card brand, last four digits and `card_consent_at`. The Stripe customer id is in `private.stripe_customers`, which no API role can read. `checkout_sessions`, `payment_tasks` and `stripe_events` have RLS on, no policies and no grants to `anon` / `authenticated`. Payment rows are readable by the customer and the owner; a cleaner reads them only for simulated jobs, never for card-paid ones. A refund still owed survives the deletion of the job or the customer's account (the task is detached, not deleted).

**Server functions.** The routes use the service-role key and call only `public.pay_*` functions (`pay_prepare_checkout`, `pay_checkout`, `pay_attach_checkout_intent`, `pay_mark_checkout_paid`, `pay_finalize_checkout`, `pay_claim_payment_tasks`, `pay_complete_payment_task`, `pay_queue_balance_retry`, `pay_record_stripe_event`, `pay_forget_stripe_event`, `pay_payment_by_intent`, `pay_mark_intent_result`, `pay_customer`, `pay_set_customer`, `pay_set_card`). They are revoked from `anon` and `authenticated`. The owner's client RPCs are `owner_retry_payment(job)`, `owner_mark_paid_offline(job, note)`, `owner_resolve_unknown_payment(job, charged, stripe_id)` and `owner_write_off_payment(task)`. The owner's offline note is stored in `payment_owner_notes`, which only the owner can read.

**Payment tasks.** A balance, a refund or a plan-visit deposit is one row in `payment_tasks`; a unique index allows one live row per job and kind. `/api/payments/run` claims due rows (`for update skip locked`), calls Stripe with the idempotency key the database hands out, and reports the result. A declined charge is retried after 1 day and again 2 days later (day 3), then left `failed` for the owner (**Owner → overview → Unpaid balances**: retry, or mark paid offline). A plan-visit deposit that finally fails cancels that visit. An attempt whose result never came back is re-claimed after 10 minutes with the same idempotency key, so it cannot charge twice — but only for 23 hours, because Stripe may forget the key after 24. After that the task is parked (`failed`, `outcome_unknown`, "Outcome unknown — check Stripe before retrying"), the owner is notified once, and nothing charges it again until the owner has looked in Stripe and either records the charge (`owner_resolve_unknown_payment(job, true, 'pi_…')`), confirms there was none (`…(job, false)`, which starts a new attempt with a new key) or marks it paid offline. A payment that arrives for a checkout that can no longer be booked (price changed, slot passed, wrong amount) is queued for a full refund in the same transaction.

**Hand-off configuration.** After the app is deployed with `PAYMENTS_SECRET` set, run once in the SQL Editor (needs the `pg_net` extension, as for notifications):

```sql
select private.set_payments_config('https://<your-app>/api/payments/run', '<PAYMENTS_SECRET>');
```

The database then POSTs to that URL (header `x-payments-secret`) whenever a task is queued, and the `clearsweep-payments-flush` cron job repeats it every 5 minutes while anything is due. Passing two `null`s switches the hand-off off. Without the config row or without `pg_net` nothing is sent and nothing fails; tasks simply wait.

**Stuck money is never silent.** The owner gets one notification when a refund fails for good, when a charge's outcome is unknown after 23 hours, when an account is deleted with an unpaid balance, and when a checkout that was paid could not be booked (the 5-minute cron finalizes any session marked `paid` for more than 15 minutes: booked if still valid, otherwise refunded). Deleting an account refunds a paid deposit on a booking that has not started and keeps every refund still owed. Amounts under 50 cents are waived, not charged. In card mode plan visits are priced from the baseline job's address, not the editable profile.

**Going from test keys to live keys.** Test-mode customers, cards and intents do not exist for live keys. Before switching keys, in the SQL Editor:

```sql
select private.set_payments_mode('simulated');
select private.clear_stripe_state();                   -- or ('CLEAR TEST DATA') if test payments are on record
-- deploy the live keys and webhook secret, then
select private.set_payments_mode('stripe');
```

**Checks.**

```sql
select payments_mode, live from app_settings;
select kind, status, count(*) from payment_tasks group by 1, 2 order by 1, 2;
select status, count(*) from checkout_sessions group by 1;
```

`tests/pilot-payments.sql` covers both modes; run it like the other suites.

## Demo accounts

All demo accounts use the password `clearsweep-demo`.

| Role | Email | Password |
| --- | --- | --- |
| Customer (first clean) | `new@clearsweep.demo` | `clearsweep-demo` |
| Customer | `customer@clearsweep.demo` | `clearsweep-demo` |
| Customer (new client, Brighton) | `priya@clearsweep.demo` | `clearsweep-demo` |
| Crew | `crew@clearsweep.demo` | `clearsweep-demo` |
| Owner (BrightClean) | `owner@clearsweep.demo` | `clearsweep-demo` |

Signed-in demo accounts can use **Demo settings → Reset demo data** to restore the seeded jobs and hub. The reset clears jobs belonging to the demo customers, including Sam, plus the demo accounts' notifications and visit preferences (Alex keeps Tuesday mornings) and every owner note. Other customers’ jobs and owner rate-card edits are preserved.

## Access rules (v0.4)

- **Roles.** Every sign-up is a `customer`, whatever the sign-up metadata says. A customer becomes `crew` only by accepting an owner's invite with the invited, confirmed email address (`accept_crew_invite`). `owner` is assigned only by `go_live()`. `profiles.role` and `profiles.crew_active` are not writable through the API.
- **Profiles.** A signed-in user reads their own profile row; the owner reads all. Other people's names come from `job_people(job_id)` and `people_names(ids)`.
- **Deactivated crew** (`set_crew_active(user, false)`) no longer see or accept open jobs and cannot go online, but keep access to the jobs already assigned to them.
- **Photos.** The `job-photos` bucket is private. Uploads go to `<user id>/...` and are stored in the database as `sb://job-photos/<object path>`; a reference must point into the caller's own folder. An object is readable by its uploader, the owner, and anyone who may view a job that references it (`can_view_photo`). Clients display photos through signed URLs.
- **Service area.** Quotes carry `serviceable` and `max_service_miles` (`rate_card.max_service_miles`, default 30, owner-editable 1–500). Booking outside the area fails with error code `CS005`.
- **Functions.** Signed-out visitors (`anon`) can execute exactly one function, `crew_invite_info(token)`. Since 1.9.0 it returns only the invitee's first name and a masked address (`email_hint`, like `j•••@example.com`) to anyone not signed in with the invited address; the full `email` comes back only when the session's address matches (`email_matches`). `take_rate_hit(key, limit, window_seconds)` is for the service role only. New functions in `public` get no `PUBLIC` / `anon` / `authenticated` execute privilege (default privileges plus the `clearsweep_lock_new_function` event trigger), so **every migration that adds an RPC must `grant execute ... to authenticated` explicitly.**

- **Operations (v0.5).** Only the owner may `assign_job`, `owner_cancel_job`, `report_no_show`, `set_owner_note`, `list_assignable_crew` and `generate_recurring_now`; a cleaner hands back an accepted job with `release_job`; `reschedule_job` is for the owner, or for the customer while the current window is at least the quoted free-cancellation hours away and the new one at least `rate_card.rush_hours` away. `profiles.notify_email` / `notify_push` are self-service columns; the visit preference is not.

`tests/pilot-payments.sql`, `tests/pilot-operations.sql`, `tests/pilot-foundation.sql` and `tests/booking-workflow.sql` cover these rules; run them with `psql -v ON_ERROR_STOP=1` against a migrated, disposable **demo** database (each rolls back).

## Production setup

Use a separate Supabase project from the demo. The migrations seed the demo accounts (public password, including a demo owner), so follow the order below exactly.

1. **Run the migrations** on the new project (`supabase db push`, or the SQL Editor in timestamp order through `20261201000019`).
2. **Lock the demo accounts** — in the SQL Editor, immediately, before the site points at this project:

   ```sql
   select public.lock_demo_accounts();
   ```

   Nobody can sign in to a `@clearsweep.demo` account afterwards.
3. **Sign up the owner account in the app** with the owner's real email address and confirm the email.
4. **Go live** — in the SQL Editor run, once:

   ```sql
   select public.go_live('owner@email');
   ```

   This deletes the seeded `@clearsweep.demo` accounts and their jobs, removes every invite and every crew/owner role granted before the switch, clears all notifications, push subscriptions and owner notes, restores the default rate card and the single seeded hub, sets `app_settings.live` (which permanently disables `reset_demo()` and the `/demo/` illustration photos), and promotes that account to owner. Review the rate card and hub afterwards. It fails if the email has no confirmed account, cannot be called through the API, is a no-op when repeated with the same email, and refuses a different email once live.
5. **Storage.** The `job-photos` bucket is private; leave it that way. Photos are served through short-lived signed URLs.
6. **Notifications.** Follow [Notifications delivery](#notifications-delivery) once the app is deployed.
7. **Payments.** The database stays in `simulated` mode after `go_live()`. When the Stripe keys and webhook are in place, follow [Payments](#payments): set the hand-off config, then `select private.set_payments_mode('stripe');`.
8. **Auth settings.** Minimum password length 10, email confirmation on, leaked-password protection on, custom SMTP, Site URL = the live domain, redirect allow-list includes `/login`, `/reset-password` and `/invite/*`.

Crew members are then added from the app: the owner invites them by email (**Owner → Crew**), and they sign up with that address and accept the invite.
