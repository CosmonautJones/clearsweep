# ClearSweep database (v0.5.0)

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

**Or in the dashboard:** open the SQL Editor and run each file in timestamp order through `20261130000017`.

## Cron jobs (pg_cron)

`20261127000008` enables `pg_cron`. All schedules are UTC.

| Job | Schedule | Runs | Purpose |
| --- | --- | --- | --- |
| `clearsweep-auto-approve` | `*/10 * * * *` | `public.auto_approve_due()` | Finalizes jobs left in `pending_review` past their `auto_approve_at`. |
| `clearsweep-recurring` | `0 9 * * *` | `public.generate_recurring_visits()` | Books the next maintenance visit for active subscribers with a visit preference (see below). |
| `clearsweep-notify-due` | `*/10 * * * *` | `public.notify_due()` | `review_reminder` (auto-approval ≤ 4 h away) and `visit_reminder` (accepted clean ≤ 24 h away), once each. |
| `clearsweep-notify-flush` | `*/5 * * * *` | `private.flush_notifications()` | Re-pokes the dispatch route while notifications from the last 24 h have been undelivered for over a minute. |

Check them with `select jobname, schedule, command, active from cron.job;`.

## Recurring visits

A subscriber sets a weekday and an arrival window with `set_visit_preference(weekday, window, paused)` (0 = Sunday; `morning` 8–11, `midday` 11–14, `afternoon` 14–17, `evening` 17–20, America/Detroit; `null` weekday / window keeps the stored value). `generate_recurring_visits()` then books one visit at a time: the later of *last visit + the plan's `cadence_days`* (essential 28, plus 14, premium 7) and *today + 3 days*, moved forward to the preferred weekday, and only once that date is within 14 days. It skips customers who are paused, have no completed baseline, already have an upcoming maintenance visit, or are outside the service area. The job copies the home details from the profile and the rooms from the baseline job, is priced with the plan's maintenance quote (condition `light`, never a rush fee), records the deposit and is marked `jobs.auto_generated`. A cancelled auto-generated visit keeps its place in the cadence (it is not booked again the next day). The owner can run it on demand with `generate_recurring_now()`.

## Notifications delivery

In-app notifications are just rows in `notifications`; they need no configuration. Push and email are sent by the app's `POST /api/notify/dispatch` route, which the database pokes whenever notifications are written (at most once per transaction) and again from `clearsweep-notify-flush` while something is still undelivered.

1. **Enable `pg_net`** (Dashboard → Database → Extensions, or `create extension if not exists pg_net;`). Without it the hand-off is a silent no-op and only in-app notifications work; the migration itself does not need the extension.
2. **Set the app's environment variables** (all optional; a channel is skipped while its keys are missing):
   `NOTIFY_SECRET` (long random string), `SUPABASE_SERVICE_ROLE_KEY`, `APP_URL`; for web push `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`; for email `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL`.
3. **Tell the database where the route is** — in the SQL Editor, with the same secret as `NOTIFY_SECRET`:

   ```sql
   select private.set_notify_config('https://<your-domain>/api/notify/dispatch', '<NOTIFY_SECRET>');
   ```

   The URL must be `https://` and the secret at least 16 characters. The request is `net.http_post(url, headers => {"x-notify-secret": <secret>}, body => '{}')`. To switch the hand-off off: `select private.set_notify_config(null, null);`. The function and the `private.notify_config` table cannot be reached through the API; the secret is stored there in plain text, so treat database access accordingly and rotate it by calling the function again.

Notification text never contains entry notes, street addresses or chat text; a payout figure appears only in the cleaner's own `job_paid_out`.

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
- **Functions.** Signed-out visitors (`anon`) can execute exactly one function, `crew_invite_info(token)`. New functions in `public` get no `PUBLIC` / `anon` / `authenticated` execute privilege (default privileges plus the `clearsweep_lock_new_function` event trigger), so **every migration that adds an RPC must `grant execute ... to authenticated` explicitly.**

- **Operations (v0.5).** Only the owner may `assign_job`, `owner_cancel_job`, `report_no_show`, `set_owner_note`, `list_assignable_crew` and `generate_recurring_now`; a cleaner hands back an accepted job with `release_job`; `reschedule_job` is for the owner, or for the customer while the current window is at least the quoted free-cancellation hours away and the new one at least `rate_card.rush_hours` away. `profiles.notify_email` / `notify_push` are self-service columns; the visit preference is not.

`tests/pilot-operations.sql`, `tests/pilot-foundation.sql` and `tests/booking-workflow.sql` cover these rules; run them with `psql -v ON_ERROR_STOP=1` against a migrated, disposable **demo** database (each rolls back).

## Production setup

Use a separate Supabase project from the demo. The migrations seed the demo accounts (public password, including a demo owner), so follow the order below exactly.

1. **Run the migrations** on the new project (`supabase db push`, or the SQL Editor in timestamp order through `20261130000017`).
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
7. **Auth settings.** Minimum password length 10, email confirmation on, leaked-password protection on, custom SMTP, Site URL = the live domain, redirect allow-list includes `/login`, `/reset-password` and `/invite/*`.

Crew members are then added from the app: the owner invites them by email (**Owner → Crew**), and they sign up with that address and accept the invite.
