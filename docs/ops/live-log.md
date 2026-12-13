# Live site log

What has been done to the live ScrubSite site (built as ClearSweep; the repo and projects keep that name) (the `clearsweep-live` Vercel project and its
Supabase database), newest first, and how it is set up now. Add an entry whenever a migration is
applied to live, a setting changes or a production deploy is made by hand.

No secrets go in this file. Name an environment variable, never its value.

## How live is set up (as of 2026-12-08, 10:15 PM Detroit time)

| Thing | State |
| --- | --- |
| App version on production | 1.9.1 (tab titles on reload, overview running totals; PR #32 merged 2026-12-08) |
| Database | `live = true`, `payments_mode = stripe`, `max_days_ahead = 90`, `require_crew_vetting = false` |
| Migrations applied | 1–31 in `supabase/migrations/`. 20, 21 and 22 were applied on 2026-12-03, 23 on 2026-12-04, 24 to 31 on 2026-12-08; see below |
| Tips, ratings, late-cancellation fee | On. Fee is $40 (Pricing → Policies), charged only on cleans booked after 11:41 PM on 2026-12-03. Google review link not set |
| Text messages | Off. No Twilio account yet; `NEXT_PUBLIC_SMS_ENABLED` not set |
| Cron jobs (UTC) | `clearsweep-auto-approve` `*/10 * * * *`, `clearsweep-cleanup` `0 7 * * 0`, `clearsweep-overdue` `*/10 * * * *`, `clearsweep-photo-cleanup` `30 7 * * 0`, `clearsweep-notify-due` `*/10 * * * *`, `clearsweep-notify-flush` `*/5 * * * *`, `clearsweep-payments-flush` `*/5 * * * *`, `clearsweep-rate-hits-cleanup` `15 4 * * *`, `clearsweep-recurring` `0 15 * * *` |
| Extensions | `pg_cron` 1.6.4, `pg_net` 0.20.4 |
| Notification hand-off | `private.notify_config` set to `https://clearsweep-live.vercel.app/api/notify/dispatch` with a 64-character secret that matches `NOTIFY_SECRET` |
| Push alerts | On: `NEXT_PUBLIC_VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` set for Production; the owner's phone is subscribed and received a test alert |
| Email alerts | Off: `RESEND_API_KEY` and `NOTIFY_FROM_EMAIL` not set yet (Resend needs a domain we control) |
| Preview deployments | Point at the demo Supabase project (Preview-only `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_APP_MODE`). The live values are Production-only |
| Leaked-password protection | Off. Supabase offers it on the Pro plan and above; the project is on Free |

### Waiting for Travis's go

- **1.10.0, booking by AI assistant** (draft PR, not merged). Needs migration 32
  (`20261213000032_assistant_door.sql`) on the demo and then live, a merge, and the demo deployed by hand.
  Nothing from it has been applied or deployed anywhere yet.

### Still to do for 0.8.0

- Optional: set the Google review link under Pricing.
- Texts stay off until a Twilio account is set up and registered for A2P 10DLC (needs the LLC's
  EIN), its keys are set (see `supabase/README.md`, Notifications delivery) and
  `NEXT_PUBLIC_SMS_ENABLED=true` is added.

### Things to know

- **Migrations on live are not tracked by the Supabase CLI.** Migrations 1–19 were applied as raw
  SQL, so `supabase_migrations.schema_migrations` doesn't exist. Before applying a new migration,
  check by hand that the previous one is there (for example, that a function or column it adds exists).
- **Production deploys build from `main`.** After changing an environment variable, redeploy the
  newest Production deployment with "Use existing Build Cache" unticked, because `NEXT_PUBLIC_*`
  values are built into the site.
- **Payment alerts go to owner accounts only.** Push alerts are per account and per device: an owner
  turns them on from the account menu on each phone.

- **The demo database is separate and runs ahead of live on purpose.** Preview deployments and the
  public demo use the demo Supabase project (simulated payments, demo accounts). A new migration is
  applied there first and tested before it goes to live. As of 2026-12-08 the demo and live both
  have migrations 1–30. On the demo, migration 19 was applied without being recorded by the migration
  tool; its functions were checked against the repo file before 20 was applied.
- **Migration 22 on live is recorded by the migration tool** under the version stamp of the moment
  it was applied, not the file's own date. Migrations 1–21 on live are not recorded there.
- **Migrations 24 and 25 on live are recorded in parts** (`v10_security_payments_integrity_part1`–`part7`,
  `v10_complete_roles_part1`–`part3`), because each file was applied in pieces copied exactly from it.
  The demo records each as one migration. Every function the two files define matches the file on live.
- **Older functions on live were applied with Windows line endings.** 21 functions last defined in
  migrations 1–18 differ from the repo files only by `\r\n` line endings; the logic is the same. A
  byte-for-byte comparison with the repo will flag them.

## Log

### 2026-12-08, 10:07–10:15 PM (Detroit time) — 1.9.1 live and on the demo, on Travis's "Ship 1.9.1"

- Migration 31 (`20261209000031_overview_totals.sql`) applied to live at 10:07 PM. Before and after,
  the owner overview returned exactly the same figures (same fingerprint of the whole answer apart from
  the map points); `private.overview_totals_drift()` returned `{}`; signed-in users can't read the
  totals tables.
- The same migration applied to the demo database at 10:10 PM; drift check `{}` on its 619 cleans.
- PR #32 (1.9.1) merged; production builds from `main`. The demo project was redeployed by hand from `main`.
- Not checked in a real browser: a page's tab title after a full reload (checked in the built HTML instead).

### 2026-12-08, 8:15–8:25 PM (Detroit time) — 1.9.0 live, demo brought up to 1.9.0

- Merged PR #30 (1.9.0) into `main`; the production deploy finished with no build or runtime errors. The landing
  page on the live site shows v1.9.0.
- Then applied `hardening` (30) to live at 8:18 PM, recorded by the migration tool, with one change from the file
  as merged: the last step dropped `notifications_undelivered_idx` as a duplicate of `notifications_claimable_idx`,
  but live never had `notifications_claimable_idx`, so on live that drop would have removed the only index the
  notification queue uses. The drop now runs only when both indexes exist (the repo file is corrected to match).
  On live, `notifications_undelivered_idx` is still there.
- Checked after: `clearsweep-rate-hits-cleanup` runs `15 4 * * *` (9 cron jobs in all); `crew_invite_info` answers
  `valid: false` for a made-up token; `audit_logs_actor_idx` and `crew_payouts_created_by_idx` were already on live
  as partial indexes, so those two steps changed nothing.
- Demo: applied the same corrected `hardening` (30) at 8:19 PM (the demo had both indexes, so it dropped the
  duplicate), then deployed the demo by hand from `main` at commit `7153745`; it shows v1.9.0. The demo database
  now has migrations 1–30, the same as live.
- Clicked through on the demo as Sam (booking: plan credits wording, rooms started from the home's bed and bath
  counts, optional photos, "Your home" line and "base price (covers homes up to …)" in the estimate) and as the
  owner at laptop width (left-hand menu, Needs attention listing booked cleans not started and missed cleans).
  Two-step sign-in shows only on the live owner account, so it wasn't clicked through.

### 2026-12-08, 8:10–8:20 PM (Detroit time) — 1.5.0 to 1.8.0 live, on Travis's "get it live"

- Applied to live, in order, each copied exactly from its repo file and recorded by the migration tool:
  `missed_clean_alerts` (26, 8:10 PM), `booking_clarity` (27, 8:11 PM), `owner_two_step` (28, 8:12 PM),
  `scale_and_photo_cleanup` (29, 8:14 PM). Before each, the function it replaces was compared with the live
  copy: `compute_quote_base` matched migration 24 exactly, `owner_overview_base` matched except the demand
  filter (and Windows line endings), and `is_owner` was the plain owner check.
- Checked after: `clearsweep-overdue` runs `*/10 * * * *`; `clearsweep-photo-cleanup` runs `30 7 * * 0`;
  `notifications_once_idx` covers `review_reminder`, `visit_reminder`, `late_start`, `no_cleaner`;
  `app_settings.photo_keep_days` = 180; `photo_cleanup_batch` finds 0 photos due (24 photos stored, all in use
  or recent). No owner has a verified two-step factor yet, so owner access is unchanged until one is added.
- Merged PRs #26 (1.5.0), #27 (1.6.0), #28 (1.7.0) and #29 (1.8.0) into `main`, each right after its migration.
- Then 1.9.0 (PR #30): see the entry above.

### 2026-12-08, night (Detroit time) — 1.9.0 hardening and polish (built; live since 2026-12-08, see above)

- Draft PR for 1.9.0, stacked on 1.8.0, with migration 30 (`20261209000030_hardening.sql`). Nothing applied
  to live and nothing deployed.
- Demo database: migration 30 not applied yet. `tests/hardening.sql` passed on the demo inside a transaction
  that was rolled back (the migration's contents were run there and undone).
- Going live needs, in order: 1.8.0 live first, then **merge and let the production deploy finish**, then
  apply migration 30 to live, then confirm the `clearsweep-rate-hits-cleanup` cron job exists. (The app goes
  first this time: 1.9.0 reads the old and new invite answers; 1.8.0 can't read the new one.)

### 2026-12-08, night (Detroit time) — 1.8.0 scale and photo cleanup (built; live since 2026-12-08, see above)

- Draft PR for 1.8.0, stacked on 1.7.0, with migration 29 (`20261209000029_scale_and_photo_cleanup.sql`).
  Nothing applied to live and nothing deployed.
- Demo database: migration 29 applied 2026-12-08 (~7:45 PM Detroit) on Travis's go-ahead.
  `tests/scale-photo-cleanup.sql` passed on the demo (all 5 tests) and was rolled back; nothing left behind.
- Going live needs, in order: 1.7.0 live first, then apply migration 29 to live, confirm the
  `clearsweep-photo-cleanup` cron job exists, then merge and let the production deploy finish. The job uses
  the existing notify config and `NOTIFY_SECRET`; no new setting.

### 2026-12-08, night (Detroit time) — 1.7.0 owner two-step sign-in (built; live since 2026-12-08, see above)

- Draft PR for 1.7.0, stacked on 1.6.0, with migration 28 (`20261209000028_owner_two_step.sql`). Nothing applied
  to live and nothing deployed.
- Demo database: migration 28 applied (`is_owner()` now also needs the code once the owner has a verified
  authenticator). `tests/owner-two-step.sql` passed on the demo and was rolled back. The demo owner has no
  authenticator, so the demo behaves as before.
- Going live needs, in order: 1.6.0 live first, then apply migration 28 to live, then merge and let the
  production deploy finish. Check that Authentication > Multi-Factor in Supabase shows the authenticator app
  (TOTP) enabled; it is on by default and free.
- If the owner loses the phone: Supabase > Authentication > Users > the owner > remove the MFA factor. Log it here.

### 2026-12-08, night (Detroit time) — 1.6.0 booking clarity (built; live since 2026-12-08, see above)

- Draft PR for 1.6.0, stacked on 1.5.0, with migration 27 (`20261209000027_booking_clarity.sql`). Nothing applied
  to live and nothing deployed.
- Demo database: migration 27 applied (relabels the quote's base line and rewrites the plan perks about credits).
  `tests/booking-clarity.sql` passed on the demo.
- Going live needs, in order: 1.5.0 live first, then apply migration 27 to live, then merge and let the
  production deploy finish.

### 2026-12-08, night (Detroit time) — 1.5.0 missed-clean alerts (built; live since 2026-12-08, see above)

- Draft PR for 1.5.0 with migration 26 (`20261208000026_missed_clean_alerts.sql`). Nothing has been applied to
  live and nothing is deployed. Live stays on 1.4.0 with 25 migrations and 6 cron jobs.
- Demo database: migration 26 applied on Travis's yes (2026-12-08, about 7:00 PM). The `clearsweep-overdue` cron job is
  scheduled there. `tests/missed-clean-alerts.sql` passed on the demo and was rolled back.
- Going live needs, in order: apply migration 26 to live, confirm the `clearsweep-overdue` cron job exists,
  then merge and let the production deploy finish.

### 2026-12-08, night (Detroit time) — 1.4.0, ScrubSite blue buttons

- No database change. Buttons, links, highlights and map pins use ScrubSite blue `#0878b8` (white text
  4.8:1). Error and warning colours stay red and amber, and the emails keep their red to match the
  Supabase sign-in emails, which were not touched.
- The theme storage key changed to `scrubsite.theme`, so a phone that had a theme saved starts on blue.
  The older themes are still in the picker.
- Deployed the demo from the PR #25 branch first (`78f7f09`) to check the blue in a browser, then
  merged PR #25 into `main` at the owner's request. Production deploy and the demo redeploy from
  `main` follow.

### 2026-12-08, evening (Detroit time) — 1.0.0 and the ScrubSite rebrand go live

- **Checked before applying:** `live = true`, `payments_mode = stripe`, 4 profiles, 5 jobs, 10 payments,
  0 pending notifications, every function the migrations depend on present, and no rows that the new
  checks would reject.
- **5:43–5:50 PM** — Applied migration `20261208000024` (security and payments integrity) in 7 parts.
- **5:55–5:57 PM** — Applied migration `20261208000025` (complete roles: customer CRM, payroll and payouts,
  refunds, hubs, crew profile, customer billing and skips, audit log, weekly `clearsweep-cleanup` job).
- Afterwards live and the demo have the same policies, columns, cron jobs and function count. Between
  the database update and the deploy below, crew on the old 0.9.0 app could not see open jobs on the
  radar (the new app reads them through `crew_radar_jobs()`).
- Merged PR #22 (1.1.0–1.3.0: opening animation, Travis's logo art, the app renamed ScrubSite, theme
  colour `#3ec0fc`, link-preview image) into `release/1.0.0`, then `release/1.0.0` into `main`, at the
  owner's request. The production deploy and the demo deploy follow below.
- The Supabase sign-in and invite email templates in `supabase/email-templates/` now say ScrubSite, but they
  only change once pasted into the live project's Auth settings.

### 2026-12-08 (Detroit time)

- **Status, nothing changed on live:** live still runs 0.9.0 (production deploy of `a618416`, merge of
  PR #21), and the live database has none of the 1.0.0 migrations. 1.0.0 is on the `release/1.0.0`
  branch with no pull request yet. Its two migrations (`20261208000024`, `20261208000025`) are on the
  **demo** database only, applied 11:46 and 11:54 AM. Applying them to live comes before 1.0.0 is
  deployed there. 1.1.0 (opening animation, no database change) is on a draft pull request based on
  `release/1.0.0`.
- **1.2.0, nothing changed on live:** Travis's ScrubSite logo art (icons, favicon, header mark and the
  splash scrubber) was added to the same draft pull request (#22) as 1.2.0. No database change, nothing
  deployed.

### 2026-12-05, late evening (Central time) — 0.9.0 live and on the demo

- **11:10 PM** — Merged PR #20 (0.9.0, dark mode with a Light / Dark / System switch, no database
  change) at the owner's request. Production deploy of `646259f` Ready, no runtime errors.
- **11:12 PM** — Deployed the demo site from `main` at the same commit, at the owner's request (the
  demo project doesn't build on its own when `main` changes). Ready, no runtime errors, serving the
  new appearance boot script. Its simulated history is untouched.
- Before the merge, every role's screens were clicked through in dark mode on the PR's preview.
  Not checked on a real iPhone yet.

### 2026-12-04, morning (Detroit time) — 0.8.2 live and on the demo

- PR #19, no database change: the owner's demand map opens on upcoming and active cleans with
  filters for the rest; sheets slide up and down without the iPhone jump; Crew buttons restyled.
- The demo site was deployed from `main` at the same commit, at the owner's request. Its six months
  of simulated history is untouched.
- Open for Monday's meeting: whether Hubs stays a top-level tab or moves under Pricing as
  "Service area" (see the questions doc).

### 2026-12-04, overnight (Detroit time) — 0.8.1 live, six months of simulated history on the demo

- **Demo database:** the simulator (`supabase/sim/install.sql`, schema `sim`) was installed and run
  with seed 42: 180 days, 604 simulated cleans, 60 customers, 11 cleaners invited. `sim.check()`
  36 of 36, no unexpected errors. Nothing was reset and nothing was torn down; the data is meant to
  stay. `Reset demo data` and the end-to-end suite must not be run while it is wanted.
- **Migration 23 (`sim_findings`)** applied to the demo and then to live through the Supabase
  connector, each in one transaction. After each apply the 21 functions it creates or replaces were
  compared with a local build of the file (source, grants, security and settings): identical on
  both. The four new indexes exist on both. Live stayed `live = true`, `payments_mode = stripe`.
- **Demo only:** `supabase/sim/enable-signin.sql` then `select sim.enable_signin();` gave the 68
  simulated accounts the public demo password so the "More people" picker can sign in as them.
- **Demo site** deployed from `release/0.8.1` before the merge and checked with Playwright against
  the simulated data: owner Jobs 1,027 page elements (was 14,174), search and filters, and the
  cleaner and customer screens viewed as simulated people. No browser errors.

### 2026-12-03, late evening (Detroit time) — 0.8.0 live

- **About 11:00 PM** — PR #15 (0.8.0) merged by the owner. Production deploy Ready, no runtime
  errors. The new parts stayed hidden until the migration.
- **11:08 PM** — Owner said yes to applying migration 22 to live. The first two tries timed out
  waiting for the approval prompt; checked after each that nothing had been half applied.
- **11:41 PM** — Applied `20261204000022_v08_tips_ratings_texts_fees.sql` to live. Checked: the
  ratings table and new functions exist, the fee setting is $40, no existing clean carries a fee
  (it applies only to cleans booked from now on), the new functions are callable by signed-in
  users only, the security check shows nothing new, and no runtime errors.
- **11:43 PM** — Clicked through the 0.8.0 screens on the preview deploy (demo database): approving
  a walk-through, rating a clean 4 stars with a comment, a $42 tip, the cleaner's Earnings showing
  the tip and the 4.0 rating, the owner overview's "Ratings & tips" panel, and the $40 fee and
  Google review link settings under Pricing. All worked. Texts stayed hidden, as expected.

### 2026-12-03, evening (Detroit time) — demo database only, live not touched

- **9:00 PM** — Applied migrations 20 and 21 to the demo database (it had stopped at 19, so the
  public demo was missing the 0.7.x database changes), then 22 (0.8.0). Before that, ran 20 → 22 on
  a local copy of the demo at 19. Checked: the new tables and functions exist, the fee setting is
  $40, and the security check shows nothing new open to signed-out visitors.
- **9:07 PM** — Tested 0.8.0 on the demo as each role, in a transaction that was rolled back so no
  demo data changed: a $20 tip (paid, cleaner alerted, a second tip refused), a 2-star rating with a
  comment (cleaner alerted, owner alerted with the comment, shows in the owner's low ratings and the
  cleaner's summary), text opt-in (a 10-digit number saved, a short one refused), "I'm on my way"
  (customer alerted, text channel added, refused on a clean that isn't upcoming), a late cancel of a
  no-deposit clean booked under the new terms ($40 fee charged), and the owner overview totals.

### 2026-12-03 (Detroit time)

- **5:39 PM** — Confirmed on the owner's phone that the 5:35 PM test alert arrived.
- **5:35 PM** — Sent a test alert (`kind = 'test'`, in-app and push) to the owner account with
  `public.notify(...)`. The dispatch route answered 200 and the notification was marked delivered
  about a second later, so the database-to-app-to-push path works end to end.
- **5:34 PM** — Merged PR #11 (0.7.2, landing page fix, no database change). Production deploy of
  `273a082` Ready, no runtime errors.
- **5:15 PM** — Redeployed production with the new alert settings. Deploy Ready, and no runtime errors
  in the hour up to 5:15 PM.
- **5:10 PM** — Ran `private.set_notify_config(...)` in the SQL Editor with a new secret, and set the
  same value as `NOTIFY_SECRET` (Production). Checked afterwards: one row, correct dispatch URL,
  64-character secret.
- **4:42 PM** — Generated VAPID keys (`npx web-push generate-vapid-keys`) and added
  `NEXT_PUBLIC_VAPID_PUBLIC_KEY` (Config) and `VAPID_PRIVATE_KEY` (Secret) for Production.
- **4:40 PM** — Moved Preview deployments off the live database: added Preview-only
  `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `NEXT_PUBLIC_APP_MODE` pointing at
  the demo project. Before this, every branch preview ran against live data.
- **4:25–4:35 PM** — Applied migration `20261203000020_polish.sql` (0.7.0) and then
  `20261203000021_review_fixes.sql` (0.7.1) to live. Checked function grants afterwards:
  `pay_alert_owner`, `pay_clear_card`, `invite_for_email`, `invite_mark_emailed`,
  `confirm_clean_checked`, `confirm_clean_window`, `go_live`, `go_live_payments` and
  `reset_demo_payments` are service-role only; nothing new is callable by `anon`.
- **4:30–4:37 PM** — Merged PR #8 (0.7.0) and PR #10 (0.7.1) into `main`. Production deploy of
  `b0eeb5e` Ready, showing 0.7.1, no runtime errors.
- **Earlier the same day** — First end-to-end run of the live site in Stripe test mode, which led
  to 0.7.0.

### Before 2026-12-03

- `go_live()` run on the live database; `payments_mode` switched to `stripe`.
- Migrations 1–19 applied as raw SQL.
