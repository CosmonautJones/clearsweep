# ClearSweep pilot — phase 2 contracts (v0.5.0): run the business

Parent design: `2026-11-28-clearsweep-pilot-design.md`. Status: approved in chat ("Phase 2 follows").
Everything here must work on free tiers and degrade gracefully when an optional key is missing.

## Rules carried over from phase 1 (do not break)

- All writes go through `security definer` functions with `set search_path = public`; tables stay
  select-only for `authenticated` (plus the two existing column grants). No grants to `anon`.
- New functions start with no API grants (default privileges + event trigger). Grant
  `execute ... to authenticated` explicitly for each function the app calls, nothing else.
- Every UPDATE/DELETE in a function has a WHERE. Error messages are plain `raise exception`
  (P0001) written for end users.
- A deactivated cleaner (`crew_active = false`) cannot receive new work.

## Database — migration `20261130000017_pilot_operations.sql`

Review fixes live in `20261130000018_pilot_operations_fixes.sql` (v0.5.1); where it changes a rule
below, the text here is the current rule.

### Dispatch (owner assigns, cleaners still claim)
- `assign_job(p_job_id uuid, p_crew_id uuid) returns void` — owner only. Job must be `open` or
  `accepted`. `p_crew_id` must be an active crew member → `crew_id` set, `status = 'accepted'`,
  `accepted_at = now()`. `p_crew_id is null` → unassign: `crew_id = null`, `status = 'open'`,
  `accepted_at = null`. Errors: `'Owners only'`, `'This clean has already started'`,
  `'Choose an active crew member'`.
- `release_job(p_job_id uuid) returns void` — the assigned cleaner hands back an `accepted`
  job → `open`. Error `'You can only hand back a clean before it starts'`.
- `accept_job` keeps working unchanged (claiming).

### Owner tools
- `reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void`
  - Owner: job `open` or `accepted`; window in the future, end after start.
  - Both callers (and `confirm_clean`): finite timestamps, start at most 120 days ahead, window
    1 to 8 hours long; otherwise `'Choose a new arrival window'`.
  - Customer (own job, `open`/`accepted`): additionally the *current* window must be at least
    `quote.cancel_free_hours` (fallback 48) away, and the *new* window at least `rate_card.rush_hours`
    away; otherwise `'Too close to the start to change online — message us instead'`.
  - Price is unchanged. Assigned cleaner stays assigned.
- `owner_cancel_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb`
  `{refunded, deposit}` — owner only; any status except `completed`/`cancelled`. Writes a
  `refund` (negative deposit) or `forfeit` payment exactly like `cancel_job`, restores redeemed
  credits, sets `cancelled`, `cancel_reason`.
- Any path that sets a job `cancelled` (trigger on `jobs`) rejects its pending scope
  adjustments. `respond_scope_adjustment` raises `'This request is no longer open'` unless the
  request is pending and the job is in `scope_adjustment_pending`.
- `report_no_show(p_job_id uuid, p_who text) returns void` — owner only. `'crew'`: job must be
  `accepted` → behaves as unassign (back to `open`) and records the note
  `'Crew no-show: <name>'`. `'customer'`: job `accepted`/`in_progress` → cancelled with the
  deposit forfeited, `cancel_reason = 'Customer no-show'`.
- `job_owner_notes (job_id uuid pk references jobs on delete cascade, note text, updated_at)`
  — owner-only select. `set_owner_note(p_job_id uuid, p_note text) returns void` (owner; empty
  deletes; max 2000 chars).
- `list_assignable_crew() returns table (id uuid, full_name text, online boolean, active_jobs int)`
  — owner only; active crew.

### Recurring visits
- `profiles` gains `visit_weekday smallint` (0 = Sunday … 6), `visit_window text`
  (`morning` 8–11, `midday` 11–14, `afternoon` 14–17, `evening` 17–20, America/Detroit),
  `recurring_paused boolean not null default false`. Not in the self-update column grant.
- `set_visit_preference(p_weekday smallint, p_window text, p_paused boolean) returns void` —
  customer with `subscription_status = 'active'`; validates values.
- Cadence days by plan: `essential` 28, `plus` 14, `premium` 7 (add `cadence_days int` to
  `subscription_plans`).
- `generate_recurring_visits() returns integer` — no API grant; pg_cron daily at 15:00 UTC
  (`clearsweep-recurring`, `0 15 * * *`: 10–11 AM America/Detroit). For each active subscriber with a preference, not paused, with a
  completed baseline job, and no upcoming (`scheduled_window > now()`, not cancelled/completed)
  `subscription_maintenance` job: next date = latest of (last non-cancelled visit or baseline
  date + cadence, today + 3 days), moved forward to the preferred weekday; create it only when
  that date is within the next 14 days. The job copies address/coords/home details from the
  profile and one room per baseline room (name, type, checkpoints for `standard`, customer
  photo = the baseline room's after photo, falling back to its customer photo). Priced with
  `compute_quote('subscription_maintenance', …, plan)`; skipped (no job) when not serviceable.
  Records the deposit payment like a normal booking and `jobs.auto_generated = true` (new
  column). Returns the number created. Idempotent when run twice.
- `generate_recurring_now() returns integer` — owner-only wrapper (granted).

### Notifications
- `notifications (id uuid pk, user_id uuid not null references profiles on delete cascade,
  job_id uuid references jobs on delete cascade, kind text not null, title text not null,
  body text not null, channels text[] not null, created_at, read_at, delivered_at,
  delivery_error text)`; index `(user_id, created_at desc)`; RLS select own; in the realtime
  publication.
- `profiles` gains `notify_email boolean not null default true`,
  `notify_push boolean not null default true`; both added to the self-update column grant.
- `push_subscriptions (id uuid pk, user_id uuid not null references profiles on delete cascade,
  endpoint text not null unique, p256dh text not null, auth text not null, created_at)` —
  no API select at all (service role only).
  `save_push_subscription(p_endpoint text, p_p256dh text, p_auth text) returns void` (upsert by
  endpoint; max 10 per user). The endpoint must be `https://`, at most 1000 characters, with no
  user info, no port other than 443 and a host of `fcm.googleapis.com`,
  `updates.push.services.mozilla.com`, `*.push.apple.com` or `*.notify.windows.com`
  (`push_endpoint_allowed`, mirrored by `src/lib/notify/endpoints.ts`). An endpoint that belongs
  to somebody else is re-owned only when the supplied `p256dh` and `auth` equal the stored ones;
  otherwise `'Invalid push subscription'`.
  `delete_push_subscription(p_endpoint text) returns void`.
- `mark_notifications_read(p_ids uuid[] default null) returns integer` — own rows; null = all.
- Internal `notify(p_user uuid, p_kind text, p_title text, p_body text, p_job uuid,
  p_channels text[] default '{inapp,push,email}') returns void` — no API grant. Titles ≤ 80
  chars, bodies ≤ 240, never contain entry notes, full street addresses or payout amounts for
  customers. At most one row per `(user_id, job_id, kind)` in 10 minutes (a repeat refreshes the
  existing row's wording and puts it back on top, unread, without sending it again), except
  `review_reminder` / `visit_reminder` (once only), `job_completed`, `job_paid_out`,
  `job_cancelled`, `review_ready`, `touch_up_requested` and `new_message` (own limit, below).
- Triggers write notifications for these events (recipient → kind):

| Event | Recipients → kind | Channels |
|---|---|---|
| Job created `open` | every active crew → `job_available`; owner → `job_booked` | crew: inapp,push · owner: inapp,push,email |
| `open → accepted` (claim or assign) | customer → `crew_assigned`; cleaner when owner-assigned → `job_assigned` | all |
| unassigned / reassigned / released | previous cleaner → `job_unassigned` (not on release); owner on release → `job_released`; customer → `crew_changed` (reassigned: names the new cleaner; back to `open` by unassign, crew no-show or release: "We're assigning a new cleaner to your clean."); back to `open` → every other active crew → `job_available` again | all · `job_available`: inapp,push |
| `accepted → in_progress` | customer → `job_started` | inapp,push |
| scope adjustment requested | customer → `scope_requested` | all |
| scope adjustment answered | cleaner → `scope_answered` | inapp,push |
| `→ pending_review` | customer → `review_ready` (body names the auto-approve time, America/Detroit) | all |
| `→ touch_up` | cleaner → `touch_up_requested` | all |
| `→ completed` | customer → `job_completed`; cleaner → `job_paid_out` | customer all · cleaner inapp,push |
| `→ cancelled` | assigned cleaner → `job_cancelled`; owner → `job_cancelled` (not when the owner did it; names the customer only when the customer did it, otherwise "This clean was cancelled."); customer unless the customer did it | all |
| rescheduled | the other parties (customer and/or cleaner; owner when the customer did it) → `job_rescheduled` | all |
| recurring visit generated | customer → `visit_scheduled` | all |
| chat message | customer's message → assigned cleaner and every owner; cleaner's → customer; owner's → customer and assigned cleaner (as "BrightClean") → `new_message`, unless that recipient already has an unread `new_message` for that job from the last 10 minutes | inapp,push · owner also email while no cleaner is assigned |

- `notify_due() returns integer` — no API grant; pg_cron every 10 minutes
  (`clearsweep-notify-due`): `review_reminder` to the customer once, when `auto_approve_at` is
  ≤ 4 h away and the job is still `pending_review`; `visit_reminder` to customer and assigned
  cleaner once, when `scheduled_window` is ≤ 24 h away and the job is `accepted`. "Once" is
  enforced with a unique partial index on `(user_id, job_id, kind)` for those two kinds.
- Delivery hand-off. Schema `private` (not exposed by the API): `private.notify_config
  (id int pk check (id = 1), dispatch_url text, secret text)`; `private.set_notify_config(url,
  secret)` (no API grant). An `after insert` statement-level trigger on `notifications` calls
  `net.http_post(dispatch_url, headers => {"x-notify-secret": secret}, body => '{}')` only when
  the config row is set and the `net` schema exists (use dynamic SQL so the migration applies
  without pg_net). Also pg_cron every 5 minutes (`clearsweep-notify-flush`) does the same when
  undelivered rows older than 1 minute exist. In-app notifications never depend on this.
- Chat: `messages` select / insert policies also admit the owner (`is_owner()`); insert still
  requires `sender_id = auth.uid()` and the column grant stays `(job_id, sender_id, content)`.
- `reset_demo` additionally clears notifications, owner notes and visit preferences for demo
  accounts (keep Alex subscribed with weekday 2 / `morning`). `go_live` clears notifications,
  owner notes and everybody's push subscriptions except the new owner's own.

Tests: `tests/pilot-operations.sql` (`begin; … rollback;`), every rule above with negative cases,
recipients per event exactly as the table says, idempotency of `generate_recurring_visits` and
`notify_due`. `tests/pilot-foundation.sql` and `tests/booking-workflow.sql` must still pass.

## App

### Notifications (agent "notify")
- Header bell with unread count on all three role shells (both modes); sheet listing
  notifications newest first, tap → marks read and routes to the job (`/customer/jobs/<id>`,
  `/crew/jobs/<id>`, `/owner/jobs?job=<id>`); "Mark all read". Realtime via the existing
  `useRealtime` hook. Must tolerate the table not existing (hide the bell).
- Web push: `public/sw.js` handles `push` (show notification `{title, body, url}`) and
  `notificationclick` (focus/open `url`). "Turn on notifications" control in the account menu
  (live) and demo menu (demo): asks permission, subscribes with
  `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, calls `save_push_subscription`. Hidden when the key is unset
  or push is unsupported. iOS note in the UI: push needs "Add to Home Screen" first.
- Toggles for `notify_email` / `notify_push` in the same place.
- `POST /api/notify/dispatch` (Node runtime): requires header `x-notify-secret` equal to
  `NOTIFY_SECRET` (constant-time compare; 401 otherwise; 503 when `NOTIFY_SECRET` or
  `SUPABASE_SERVICE_ROLE_KEY` is unset). Using the service-role client: take up to 50
  notifications with `delivered_at is null` created in the last 24 h, oldest first; for each,
  push to the user's subscriptions when `'push' = any(channels)`, the profile has `notify_push`
  and VAPID keys are set (`web-push` package, one user's subscriptions in parallel; delete subscriptions that return
  404/410 or whose endpoint fails the host allowlist, without sending to them); email
  when `'email' = any(channels)`, `notify_email`, and `RESEND_API_KEY` + `NOTIFY_FROM_EMAIL` are
  set (Resend REST API via fetch; recipient = the auth user's email via the admin API; plain,
  mobile-friendly HTML + text with one button to `APP_URL` + path; never to
  `@clearsweep.demo` addresses). Then set `delivered_at` (and `delivery_error` when every
  attempted channel failed). A provider 4xx other than 408/429 is permanent: delivered with
  `delivery_error`, no retry. The request has a 45 s budget: rows it did not reach stay
  unclaimed and a row still sending is released, so the next run sends them. Never log tokens, emails or bodies. The service-role key must
  never reach the client bundle.

### Operations UI (agent "ops")
- Owner → Jobs detail: Assign / Reassign / Unassign (picker from `list_assignable_crew`),
  Reschedule (reuse the wizard's day + window picker), Cancel (refund or keep deposit, reason),
  No-show (crew / customer), private note, Messages (the job chat; the owner writes as
  "BrightClean"). Each destructive action confirms first.
  `/owner/jobs?job=<id>` opens that job's sheet.
- Crew: "Hand back this clean" on an accepted job (confirm).
- Customer tracker: "Change time" on open/accepted jobs (same picker; shows the server's
  message when too close). Home: a "Your regular visits" card for active subscribers — set
  weekday + window, pause/resume, shows the next scheduled visit; uses `set_visit_preference`.
- Owner overview: "Schedule recurring visits now" button (`generate_recurring_now`) with the
  count created.
- Version `0.5.0` (`0.5.1` with the review fixes).

## Environment variables (all optional; features hide when unset)

`NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `NOTIFY_SECRET`,
`SUPABASE_SERVICE_ROLE_KEY`, `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL`, `APP_URL`.

## Not in phase 2

Owner creating a client who has no account (needs email delivery live first); SMS; server-side
verification of booking coordinates and hiding payout figures from customers (phase 3, with
payments).
