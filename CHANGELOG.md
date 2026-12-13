# Changelog

Every ClearSweep release, newest first. The running version is shown in the app (`src/lib/version.ts`)
and in `package.json`. Database changes ship as SQL files in `supabase/migrations/`; a release that
needs one says so, and the migration must be applied before the release is deployed.

What has actually been run against the live site (migrations applied, deploys, settings) is logged
separately in [docs/ops/live-log.md](docs/ops/live-log.md). Test results for each review are in
[docs/qa/](docs/qa/).

## 1.10.0 — 2026-12-13

**Database change:** `supabase/migrations/20261213000032_assistant_door.sql`. Deploy and migration can go in either
order: until the migration is applied, the new assistant door answers "isn't switched on yet" (503) and nothing
else changes. Tests: `tests/assistant-door.sql` (database, rolls back) and the new tests in `src/lib/assistant/`
and `src/app/api/mcp/route.test.ts`. On the demo database (Dec 13, run and rolled back) the migration applied
cleanly and every check in `tests/assistant-door.sql` passed; nothing was left behind.

- **Customers' AI assistants can set up a clean.** A new public booking door lets an assistant price a first
  clean, list open arrival windows and make a booking link, as a remote MCP server (`/api/mcp`) and as a JSON
  API (`/api/assistant/v1/`, described in `openapi.json`), with a plain guide at `/llms.txt`. It can't book,
  hold a time or take money: the link opens the booking screen with the home and time filled in, and the
  customer checks it, adds the address and pays the deposit themselves. See
  [docs/assistants/booking-door.md](docs/assistants/booking-door.md).
- **New customers still start with the Baseline Deep Clean.** A maintenance request is priced as the baseline
  first, and the booking screen keeps its usual rules for who can book what.
- **No customer data goes out.** Two new database functions, `assistant_rules()` and `assistant_quote()`, give
  the price lines, total, deposit and policies from the rate card and nothing else (no addresses, hubs,
  distances or payouts). The travel fee is added in the app once the customer enters the address.
- **Limits on the public door:** 30 requests a minute, 600 a day and 40 booking links a day per caller, plus a
  site-wide daily cap (`ASSISTANT_DAILY_CAP`). Unknown fields are refused.
- **Booking screen:** a link from an assistant opens at `/customer/book/assist/<code>`, keeps its own draft,
  and shows "Your AI assistant filled this in" until the customer moves on.

## 1.9.1 — 2026-12-08

**Database change:** `supabase/migrations/20261209000031_overview_totals.sql`. Deploy and migration can go in
either order: the overview returns the same keys and the same figures before and after. Tests:
`tests/overview-totals.sql` (database, rolls back) and `src/components/TitleSync.test.ts`. Builds on 1.9.0 and
fixes two items the 1.9.0 check found not fully met. On the demo database (Dec 8 and 9, each run rolled back) the
overview gave the same answer before and after the migration, and `tests/overview-totals.sql` found the totals
matching a full recount after every step.

- **Tab titles survive a full reload:** 1.9.0 set the tab title after the page loaded, but on a full page load
  Next.js streamed the site-wide title in afterwards and overwrote it, so a reloaded page showed
  "ScrubSite — See every room get clean". Each page's title ("Jobs · ScrubSite") is now part of the page itself,
  in the HTML the server sends, and the site-wide title is gone. Share previews keep their title.
- **Owner overview no longer re-adds every past clean:** the overview's all-time figures (revenue, payouts,
  travel fees, deposits held, money collected, jobs by status, average distance) now come from running totals
  that the database keeps up to date on every change to a clean or a payment, instead of adding up all history
  on each load. The map's demand points show open cleans and cleans completed in the last year. The figures are
  the same as before; `private.overview_totals_drift()` recounts everything and returns `{}` when the totals agree.
  The second check found two rare timing gaps (a payment saved while its clean was being deleted, or while the
  clean's payments mode was switching, could leave the money-collected total off). The triggers that keep the
  totals now take one shared lock, so those writes wait for each other. The test covers new, changed, moved and
  deleted cleans and payments and a payments mode switch; it does not cover truncating tables or two sessions
  writing at once.
- **Indexes for the overview's remaining recent-only counts:** payments by kind and date, reviews by date, open
  payment tasks, recently completed cleans and active subscribers.
- `owner_overview_v07()` is no longer used by the overview and is left in place for now.

## 1.9.0 — 2026-12-08

**Database change:** `supabase/migrations/20261209000030_hardening.sql`. Unlike earlier releases, **deploy
this release first, then apply the migration**: the new invite page reads both the old and the new answer
from the database, but the 1.8.0 invite page can't read the new one. Tests: `tests/hardening.sql`. Builds on 1.8.0.

- **Crew invite links show less:** someone who opens an invite link without being signed in as the invited
  person now sees only the first name and a masked address (`j•••@example.com`), not the full name and email.
  Sign-up asks for the address the invite went to and checks it against the mask; the database still only
  accepts the invite from that exact address.
- **Wrong-area pages never flash:** a check that runs before `/customer`, `/crew` and `/owner` pages are sent
  sends a signed-out visitor to sign-in, and a signed-in person to their own area, before anything of the
  page shows. It reads cookies only. The in-app check and the database rules are unchanged behind it.
- **Address lookup limits hold across servers:** the daily caps on address lookups (200 per person, 2,500 for
  the business, `GEOCODE_DAILY_CAP`) are now counted in the database, so they hold however many server
  copies are running. Old counters are cleared nightly.
- **Owner on a laptop:** from laptop width the owner's menu moves to a left-hand rail and the pages use the
  full width, instead of a phone-width column with a bottom bar.
- **Loading looks like the page:** pages show a light outline of what's coming instead of a spinner, and it
  only appears if loading takes more than a moment.
- **Small fixes:** browser tabs name the page ("Jobs · ScrubSite"); "Standard" cleans are called
  "Maintenance" everywhere, matching the booking screen; the owner's money tiles say "Revenue, all time" and
  "Business take, all time"; on a phone, saving prices offers a button straight to the updated quote;
  initials ignore the business name after "·".
- **Database tidy-up:** two missing indexes added (audit log by person, payouts by creator) and one duplicate
  index removed. The removal only runs where both copies exist: the live database never had
  `notifications_claimable_idx`, so there `notifications_undelivered_idx` is the one the notification queue uses
  and it stays. (Corrected after merge, before it was applied anywhere.)
- **Kept on purpose, now written down:** the Content-Security-Policy keeps `'unsafe-inline'` for scripts
  (reason in `next.config.ts`), and `pg_net` stays in the `public` schema because Supabase can't move it
  without breaking the scheduled calls.

## 1.8.0 — 2026-12-08

**Database change:** `supabase/migrations/20261209000029_scale_and_photo_cleanup.sql`. Apply it before
deploying this release. Tests: `tests/scale-photo-cleanup.sql`. Builds on 1.7.0.

- **Old photos are cleaned up:** photos of cleans that finished more than 180 days ago are deleted every
  Sunday, and so are photos uploaded during a booking that was never finished (after a week). Storage on
  Supabase's Free plan is 1 GB, about 250 cleans' worth of photos, so without this it would fill within
  months. The period is `app_settings.photo_keep_days` (30 to 3650 days); see `supabase/README.md`.
- **Owner overview reloads less and sends less:** a burst of job changes now causes one reload of the
  overview 1.5 seconds after the last one, not one per change, and the demand map holds open cleans and
  the last 12 months of finished ones instead of every clean ever. The map chip reads "Completed (past year)".
- **Live updates are narrower:** a cleaner's home screen listens only to their own jobs, and a customer's
  list listens only to the rooms of their cleans still under way, instead of every room change in the
  business. What people see is unchanged.

## 1.7.0 — 2026-12-08

**Database change:** `supabase/migrations/20261209000028_owner_two_step.sql`. Apply it before deploying
this release. Tests: `tests/owner-two-step.sql`. Builds on 1.6.0.

- **Two-step sign-in for the owner:** on the live site the owner can turn on a 6-digit code from an
  authenticator app (Google Authenticator, 1Password, Authy and the like) under the account menu, Two-step
  sign-in. Once it's on, every owner sign-in asks for the code before any owner screen opens, and the
  database (and the server route that emails crew invites) refuses owner access to a session that hasn't
  passed the code, so a stolen password alone can't
  reach the business. It can be turned off again from the same place. Owners who don't turn it on sign in as
  before. Lost phone: remove the factor in Supabase (Authentication > Users > the owner > MFA factors) and the
  password works alone again. The demo never asks for a code.
- **Terms at sign-up:** the sign-up form now says "By creating an account you agree to the Terms and Privacy
  Policy", with both linked.
- **Account emails say ScrubSite:** the subjects and sender name in `supabase/email-templates/README.md` now
  match the ScrubSite templates. They change on the live site only once pasted into Supabase Auth settings.

## 1.6.0 — 2026-12-08

**Database change:** `supabase/migrations/20261209000027_booking_clarity.sql`. Apply it before deploying
this release. Tests: `tests/booking-clarity.sql`. Builds on 1.5.0.

- **Estimate no longer looks like the wrong home size:** the first price line used to read
  "Deep-clean base · up to 1,200 sq ft, 3 bd / 2 ba" (demo rates), which customers read as their own home. It now says
  "Deep-clean base price (covers homes up to …)", and the estimate shows "Your home: 2 bed · 1 bath · 1,200 sq ft"
  under its heading for first and one-time cleans. Prices are unchanged.
- **Rooms aren't asked twice:** the rooms step now starts from the bedroom and bathroom counts given on step 1
  (kitchen, living room, each bedroom, each bathroom). Customers remove or add rooms from there.
- **Room photos are optional:** a missing photo no longer blocks booking. The step shows how many rooms have
  no photo and says photos help the cleaner arrive ready.
- **Privacy note corrected:** it now says the assigned cleaner sees the rooms and photos too (it used to say
  only the customer and the business).
- **Plan step says one thing about credits:** plans earn a free deep clean every 12 completed visits; the
  plan cards and perks now say "About N free deep cleans a year (1 per 12 visits)" instead of "N credits / year".
  The owner's Pricing page uses the same words.
- **Shorter first step:** entry instructions (door code, lockbox, pets) sit behind an "Add entry instructions"
  button unless some are already on file.

## 1.5.0 — 2026-12-08

**Database change:** `supabase/migrations/20261208000026_missed_clean_alerts.sql`. Apply it before deploying
this release. Tests: `tests/missed-clean-alerts.sql`. Builds on 1.4.0.

- **Late-start alerts:** when a booked clean is 30 minutes into its arrival window and hasn't been started,
  the owner and the assigned cleaner each get one alert. The cleaner's says to tap Start cleaning on arrival
  or hand the clean back. The customer isn't told automatically; the owner decides what to say.
- **No-cleaner alerts:** when an open clean still has no cleaner 2 hours before its window, the owner gets one
  alert. Once the window starts, the customer gets one too ("Still finding your cleaner"), and the existing
  "Your cleaner is confirmed" alert follows when someone is assigned.
- A new scheduled job, `clearsweep-overdue`, checks every 10 minutes. It only looks at windows from the last
  12 hours, so old records never send a burst of alerts, and it never cancels or charges anything.
- **Needs attention now:** the owner's box on Overview now also lists booked cleans that haven't started
  (last 7 days) and cleans whose time passed with no cleaner (last 14 days), newest first, with counts.
- **Radar:** cleaners no longer see offers whose arrival window has ended.
- The bell shows the two new alerts with their own icons.

## 1.4.0 — 2026-12-08

No database change. Builds on 1.3.0.

- **Blue buttons:** the app's buttons, links, highlights and map pins are ScrubSite blue (`#0878b8`) in place
  of red. It's the logo's sky blue, deepened so white text on a button stays easy to read (4.8:1, a little
  better than the old red). Light tints use `#e2f4fd`. Dark mode lifts the blue text the same way it did the red.
- **Theme picker:** "ScrubSite Blue" is the new default and first choice. The other themes, including Dasher Red,
  are still there. The saved choice moved to a new storage key, so a phone that had red saved starts on blue.
- Error and warning colours stay red and amber. Emails keep their red for now, so the crew invite and alert
  emails still match the Supabase sign-in emails, which change only when the templates are pasted in.

## 1.3.0 — 2026-12-08

No database change. Builds on 1.2.0.

- **ScrubSite everywhere:** the app now says ScrubSite instead of ClearSweep: the header, sign-in, home page,
  help, privacy and terms pages, the version line, alert and email text, the offline page and the install
  name on a phone's home screen. "by BrightClean" stays where it was.
- **Theme colour:** the phone's browser bar and the installed app's colour are ScrubSite sky blue (`#3ec0fc`)
  in place of red. The buttons inside the app keep their current colours.
- **Link preview:** sharing a link to the app shows the ScrubSite logo (`public/brand/scrubsite-og.png`).
- The Supabase sign-in email templates in `supabase/email-templates/` say ScrubSite too; they only change for
  real emails once they are pasted into each project's Auth settings.

## 1.2.0 — 2026-12-08

No database change. Builds on 1.1.0.

- **Logo and icons:** Travis's ScrubSite logo replaces the placeholder art. The smiling scrubber character is
  now the app icon, the favicon, the phone home-screen icons (iPhone and Android) and the small mark in the
  app header, sign-in screen and home page. The full logo and the wordmark are in `public/brand/` as
  transparent PNG and SVG.
- **Opening animation:** the scrubber that scrubs the name in is now his character, a little larger, with
  bubbles and glow in its own blue and green.
- **Brand colours:** sky blue `#3ec0fc`, bristle `#ceeefe`, leaf `#cbfbc7` and `#a6ec78`, forest outline
  `#0a3a1c` and cream `#fdf4e5`, taken from the logo.
- The app's name text, the install name and the red theme colour still say ClearSweep until the full rename.

## 1.1.0 — 2026-12-08

No database change. Builds on 1.0.0 (branch `release/1.0.0`).

- **Opening animation:** on a black screen the ScrubSite scrubber drops in, tilts and scrubs across, and its
  bubble trail reveals the name in white before the app opens. It runs 3 seconds, plays once per browser tab,
  and a tap or key press skips it. It doesn't play for automated browsers or when the device asks for less
  motion. `?splash=on` forces it, `?splash=off` skips it and `?splash=at:<seconds>` holds one moment for
  screenshots.
- **Brand files:** the name lives in one place (`BRAND_NAME` in `src/lib/brand.ts`), and the scrubber mark and
  the logo on black and on white are in `public/brand/` as placeholder vector art. See
  [docs/brand/README.md](docs/brand/README.md).

## 1.0.0 — 2026-12-08

Migrations `20261208000024_v10_security_payments_integrity.sql` and `20261208000025_v10_complete_roles.sql` (apply in order to Demo first, then Live, before deploying).

Complete-system audit and 1.0 release covering security, payment & accounting integrity, performance, accessibility, and full feature parity across Owner, Crew, and Customer roles.

### Security, Privacy & Database Integrity
- **Plan credit & rush-fee fairness:** Deep-clean credits accrue at 1 credit per 12 completed paid maintenance visits (`plan_visits_completed`) instead of upfront on baseline completion. Redeemed `credit_deep` cleans are locked to the baseline home's specs, and plan rush discounts apply only after the baseline clean is complete. Late cancels and customer no-shows forfeit redeemed credits (refunded only inside the free cancel window).
- **Pre-accept home privacy on Crew Radar:** Open jobs on the Radar now return approximate area (`city, state zip`) and jittered coordinates (`crew_radar_jobs`); exact street addresses and customer interior room photos are revealed only after a cleaner accepts the job.
- **HTTP security headers & CSP:** Added `Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, and disabled `X-Powered-By`. Removed inline event handlers from `offline.html` and bumped service worker cache to `v2`.
- **Inbound Twilio SMS webhook (`/api/twilio/webhook`):** Verifies Twilio HMAC-SHA1 signatures and processes `STOP` / `START` / `HELP` keywords via `pay_record_sms_opt`.
- **Payments, webhooks & accounting:** Guarded `tip_job` against duplicate tips and `outcome_unknown` tasks; declined `tip` and `cancel_fee` tasks fail immediately instead of silent retry; added `payment_intent.payment_failed` task-id fallback and `charge.refunded` external refund syncing; customers can self-retry declined late-cancellation fees; fixed Stripe baseline address fallback and delinquent-customer skip in `generate_recurring_visits`; fixed waived `<$0.50` deposits and offline overpayment refunds in `finalize_job`; fixed `owner_write_off_payment` and `owner_overview` accounting.
- **Database performance & reliability:** Eliminated `auth_rls_initplan` per-row re-evaluation across RLS policies, added 13 missing FK/query indexes, added crash-safe notification claiming (`notify_claim_batch` / `notify_finish`), added owner `audit_logs`, added weekly retention cleanup cron (`clearsweep-cleanup`), and hardened `realtime.ts` reconnection on wake/online.

### Complete 3-Role Experience (Owner, Crew, Customer)
- **Owner Console:** New **Clients** CRM tab (`/owner/customers`) with search, filters (`All`, `Plan members`, `Unpaid`, `Needs baseline`), detail drawer, and deep-clean credit adjustments; **Crew Payroll** tab on `/owner/crew` with period filters, `Record payout` ledger (`crew_payouts`), 90-day ratings, active-job deactivation warnings, and CSV export; **Issue Refund** (full/partial) and enriched **Job Detail** drawer (customer phone/email links, entry notes, scope adjustments with withdraw, ratings, tips, photo lightbox); **Urgent Attention** alerts, period revenue strip, clickable status filters, all-hub map rings, and System Status on Overview; safe hub deletion (`owner_delete_hub`); CSV exports on Jobs, Clients, and Payroll; live-mode copy fixes on Pricing.
- **Crew App:** Sort pills (`Closest`, `Highest pay`, `Soonest`), Carousel/List toggle, proactive schedule-conflict badge, persisted radar radius, and instant Realtime updates on Radar; photo lightbox, `"Can't access home"` lockout alert (`crew_report_lockout`), scope-request withdrawal (`withdraw_scope_adjustment`), and Before+After validation on Job page; pay-period filter, recorded payroll history, tips included across cards/payouts, and CSV export on Earnings; editable base address, radius, and weekly availability in Account menu.
- **Customer App:** Full plan management (join, switch tier, pause/resume, skip next visit, cancel plan) and 12-visit deep-clean credit progress bar on Home; reusable baseline room photos and prefilled saved entry/layout notes in Booking wizard; Compare-to-Baseline toggle, touch-up quick chips, and 2-step approve confirmation in Walk-Through; post-clean issue reporting (`customer_report_issue`), self-retry for failed cancel fees, and printable receipts; centralized **Billing & Receipts** page (`/customer/billing`); full-screen photo lightbox; Terms, Privacy, Help, custom 404, and Error boundary pages.

## 0.9.0 — 2026-12-06

No database change.

- **Dark mode.** Every screen for every role (landing, sign-in, booking, the customer's cleans and
  walk-through, the crew radar, jobs and earnings, the owner's overview, jobs, crew, hubs and pricing,
  sheets, toasts and forms) has a dark look: near-black greys and off-white text rather than pure black
  and white, which is easier on the eyes at night. Text keeps at least WCAG AA contrast.
- **Light, Dark or System.** The Theme card (account menu on the live site, Demo menu on the demo) now
  starts with a Light / Dark / System switch. System is the default and follows the phone or computer,
  including when it changes at sunset. The landing and sign-in pages have a sun/moon button. The choice is
  saved on the device and applied before the page draws, so a dark page never flashes white. A link with
  `?appearance=dark` (or `light`, `system`) presets it, like `?theme=`.
- **Maps go dark too.** In dark mode every map uses the dark basemap the crew radar already had.
- **Card form.** Stripe's card form uses its dark style in dark mode.
- Brand colours work in both modes: their pale tints become dark tints, brand-coloured text is lifted so
  it stays readable, and Graphite's near-black brand becomes a mid grey in dark mode so buttons don't
  disappear. Emails are unchanged.

## 0.8.2 — 2026-12-04

No database change.

- **The owner's demand map opens uncluttered.** It used to pin every clean ever booked (hundreds
  after a few months). It now opens on "Upcoming & active", with filters for "Needs a cleaner",
  "Completed" (the history) and "All", each with its count. The "where to open the next hub" advice
  still uses every clean.
- **Crew screen buttons** (Call, Checks, Deactivate) are outlined, roomier and span the card, so they
  read as buttons and the labels no longer crowd the edges.
- **Sheets open and close smoothly.** On iPhone a sheet could appear near the top of the screen for
  a moment before settling at the bottom. Every sheet now slides up from the bottom and slides back
  down when closed, with the dimmed background fading in and out.

## 0.8.1 — 2026-12-04

PR #17. Migration `20261204000023_sim_findings.sql` (apply before deploying; it cannot be applied twice).

What a six-month simulation of the business turned up (about 610 cleans, 60 customers and 8 cleaners
in the demo database; see `supabase/sim/FINDINGS.md`). Every screen works before the database
migration too: where a new database function is missing the app does what 0.8.0 did.

- **Fixed: a price change no longer re-rates the cleaner's whole payout.** Approving a scope change
  used to recalculate the cleaner's pay for the entire clean at today's pay rate. The booked payout
  now stays, and only the change is paid (or taken back) at the rate the clean was booked at.
- **Owner Jobs is paged.** It used to draw every job at once (about 14,000 page elements and a
  90,000 px tall page with 610 jobs). It now loads 30 at a time, with "Load more" that also loads by
  itself as you scroll. New: a search box (customer, address or cleaner), a date filter (This week,
  This month, Last 3 months, All time, or your own from–to days), a "Showing 30 of 505" count, and
  "Clear filters". The status tabs and the Value / Crew payouts / Business take figures follow the
  search and dates. Filters are kept in the address, so Back and a shared link restore them, and
  coming back to the list puts you where you were. New and changed jobs still appear by themselves.
  Each row now names the assigned cleaner.
- **Long lists elsewhere.** A cleaner's My Jobs and Earnings and a customer's My Cleans show finished
  cleans 30 at a time ("Show more"). Earnings totals still cover everything.
- **One cleaner, one clean per arrival window.** When a cleaner accepts, or the owner assigns, a
  clean that overlaps one the cleaner already holds, the app says so and links to the clean that is
  in the way. The assign sheet marks cleaners who are "Busy then" before you tap.
- **No-shows only once the arrival window has started.** Before that, "Cleaner didn't show" and
  "Customer wasn't there" explain why not and offer the right action instead: reassign or unassign,
  or cancel the clean.
- **Before photos are required to submit.** Submit for walk-through stays off until every room has a
  Before and an After photo, and says which rooms are missing which. A re-submit after a touch-up
  still only needs the After photos.
- **Demo only: view the demo as a simulated person.** The "Switch demo role" menu has a "More
  people" section with simulated cleaners and customers (busiest cleaner, a plan member, someone
  with a walk-through waiting…). The menu shows who you are viewing as; pick one of the four demo
  seats to go back. Not part of the live site: the code is compiled out of a live build.
- The owner overview no longer says "live" under the title (on the demo that read as "the live
  site"); it says the figures update automatically.

## 0.8.0 — 2026-12-04

**Needs database migration `20261204000022_v08_tips_ratings_texts_fees.sql`.** Deploy this version
first, then apply the migration: the late-cancellation fee is only ever charged on a card agreed to
after the migration was applied, and the card agreement wording that mentions the fee ships in this
version. Every screen works before the migration too; the new parts simply stay hidden.
Applied to live on 2026-12-03 at 11:41 PM Detroit time (see the live log).

- **Tips.** After approving a clean, the customer can tip the cleaner (15 / 20 / 25% or their own
  amount, $1 up to the clean's price with a $100 floor and a $500 cap) for 14 days. It is charged to
  the card on file and all of it goes to the cleaner. Cleaners see tips in Earnings; the owner sees
  the last 30 days on the overview. Tips are not counted as business revenue.
- **Ratings.** Customers rate an approved clean 1 to 5 stars for 30 days, with an optional comment,
  and can change it for 14 days. The cleaner sees their stars (never the comments). The owner sees
  the 90-day average and every rating of 3 stars or fewer with its comment, and gets an alert for a
  low one. If the owner saves a Google review link (Pricing), every customer who rates is offered
  it, whatever the score, because Google doesn't allow asking only happy customers.
- **Text messages.** Opt-in texts for the day-before visit reminder and for "your cleaner is on the
  way". Sent through Twilio, and only once the Twilio keys are set; until then nothing is texted and
  the opt-in stays hidden (`NEXT_PUBLIC_SMS_ENABLED`). Consent is recorded with its time, every text
  ends with "Reply STOP to opt out", and a STOP reply turns texts off in the app. A text is never
  sent twice: a timed-out send is not retried.
- **"I'm on my way."** On an accepted clean, from 3 hours before the arrival window to 3 hours after
  it starts, the cleaner can tap "I'm on my way" with an optional arrival estimate. The customer
  sees it on the clean's page and gets an alert (and a text, if on).
- **Late-cancellation fee.** A new rate card setting (default $40, Pricing → Policies). Cancelling
  inside the free-cancellation window, or a customer no-show, costs the deposit or the fee,
  whichever is more: a paid deposit counts toward the fee and only the difference is charged. Never
  more than the clean's price. The fee is shown in the booking terms and the cancel sheet, and the
  card agreement now mentions it. It applies only to cleans booked after the migration, and is
  charged only on a card agreed to after it; otherwise it is recorded as "Not collected". The owner
  can retry a declined fee or waive one from the overview. A cleaner's no-show never charges one.
- Receipts label tips and fees, and show a waived or uncollected fee as such.

Not changed, on purpose: a late cancellation still returns any plan credit used, as before. That is
an owner decision, not part of this release.

## 0.7.4 — 2026-12-03

No database change. Map improvements, Uber-style.

- **Find yourself again.** Every map (cleaner radar, owner overview, hubs) has a locate button in the
  bottom corner. The first tap asks the browser for your location and shows a blue "you are here"
  dot with an accuracy halo (and a direction cone while moving); later taps fly back to it. If
  location is off, it goes to your base (cleaners) or the main hub (owner) and says so. Nothing
  asks for location on page load; if the browser already allowed it, the dot just appears.
- **Re-center pill.** Pan or zoom away until you (or your base) are off the map and a blue
  "Re-center" button appears at the bottom.
- **The map stops fighting you.** Once you pan or zoom, new jobs arriving no longer snap the view
  back. Swiping offer cards slides the selected job into view instead. A "Show everything" button
  puts back the automatic view.
- **Zoom buttons on computers.** + / − appear on mouse-driven screens only; phones keep pinch.
- **Directions.** The cleaner's active job now opens driving directions from where they are
  (Google Maps) instead of just a search for the address.

## 0.7.3 — 2026-12-03

PR #13. No database change.

- While the hub list was still loading, the owner overview read "0 active hubs" and "No hub yet".
  Those two spots now stay blank until the list has arrived.

## 0.7.2 — 2026-12-03

PR #11. No database change.

- The two top feature cards on the landing page sat underneath the red hero, which cut off their
  tops. They now sit on top of it, with a little more room at the bottom of the hero.

## 0.7.1 — 2026-12-03

PR #10. Migration `20261203000021_review_fixes.sql`.

- **Owner payment alerts.** A customer's dispute and a refund that bounced after Stripe accepted it
  now land in every owner's bell (and push / email when those are set up), tied to the clean.
  Before, both were only a server log line. New service-role-only `pay_alert_owner()` and
  notification kind `payment_alert`.
- **No new booking while a charge has failed.** A customer whose balance or visit deposit failed is
  asked to update their card and retry that charge before booking again. The check runs before the
  card is touched.
- **Start window.** Once the app is live, a cleaner can start a clean from 2 hours before its
  arrival window, not weeks early. The demo is unchanged.
- **Removing a card after a cancelled clean.** 0.7.0 refused this for ever if the cancelled clean's
  deposit was due or had failed. A charge still being checked keeps blocking.
- **Balance retry uses the current card label**, so a customer who just swapped cards isn't marked
  "no card".

## 0.7.0 — 2026-12-03

PR #8. Migration `20261203000020_polish.sql`. Came out of the first end-to-end run of the live site
in Stripe test mode.

- **Payments:** card-only card form (Link and wallets off in code; Link must also be off in the
  Stripe dashboard). Pay with the card on file at checkout (3-D Secure supported) or use another
  card. Remove card, refused while anything is owed, a plan is active or a payment is in progress.
  One card on file; automatic charges only use the card the app shows.
- **Booking:** month calendar ("More dates") in booking and both reschedule sheets. Owner-set
  booking horizon `max_days_ahead` (default 90 days, 14–365), replacing the fixed 120.
- **Accounts and crew:** sign-up is for customers, cleaners join by invite. Crew invites are emailed
  when SMTP or Resend is configured. Cleaner checks (ID, background, insured) with an optional
  "require checks" gate and badges on the customer's job page. Owner first-steps checklist.
- Review fixes before merge: card removal blocked during a payment, charge only the card on file
  shown, first-steps layout.

## 0.6.0 — 2026-11-28

PR #7. Migration `20261201000019_pilot_payments.sql`.

- Real card payments with Stripe behind a switch (`payments_mode`, `simulated` by default):
  checkout sessions, a payment-task queue for balances, plan-visit deposits and refunds, Stripe
  event de-duplication, owner tools (retry, mark paid offline, resolve unknown outcome, write off).
- Server routes for checkout, the Stripe webhook, the payment runner and card on file; signed
  address tokens from `/api/geocode`.
- Card checkout sheet with consent, card on file, truthful receipts and failure messages, owner
  unpaid-balances area.

## 0.5.3 — 2026-11-28

PR #6. Chat never labels a sender as BrightClean before the job's names have loaded, and retries
the lookup.

## 0.5.2 — 2026-11-28

PR #5. Fixes from the end-to-end run: the status line clears on the next action, the reschedule
picker starts empty off-grid, the rate form names invalid fields, radar cards are labelled.

## 0.5.1 — 2026-11-28

Review fixes for the operations release. Migration `20261130000018_pilot_operations_fixes.sql`.

## 0.5.0 — 2026-11-28

PR #3. Migration `20261130000017_pilot_operations.sql`. Owner dispatch, reschedule, cancel and
no-show tools, crew hand-back, customer change-time and regular visits, notifications (in-app,
push and email hand-off) and three cron jobs.

## 0.4.0 — 2026-11-28

PR #2. Migrations `20261129000015_pilot_foundation.sql` and `20261129000016_pilot_hardening.sql`.
Real accounts for the pilot: sign-up, login, password reset, crew invites, owner crew page, role
guards, `go_live()`.

## 0.3.0 — 2026-11-27

PR #1. Migrations `20261128000012` to `20261128000014`. Recoverable demo bookings, retry-safe
checkout, consistent pricing, version-checked owner rate edits and end-to-end test coverage.

## 0.2.2 — 2026-11-27

Playwright visual QA fixes for small phones (header, menu and chat clipping, sticky bars, pills,
radar map fit) and a hydration race. Report in `docs/qa/2026-11-27-v0.2.2-visual-qa.md`.

## 0.2.1 — 2026-11-27

Review fixes: touch-ups need a fresh after photo, swipe-friendly compare slider, debounced realtime
refetches, safe-area offsets, stale quote error, countdown rounding, rate precision.

## 0.2.0 — 2026-11-27

The BrightClean model: property-based pricing with an owner rate card, service hubs and travel
fees, baseline-first onboarding, plans with deep-clean credits, 50% deposit, cancellation and rush
fees, guided checkpoints and detail shots, digital walk-through approval and touch-ups, owner
console, crew radar.

## 0.1.3 — 2026-11-27

Runtime-swappable color themes with a picker in the demo menu and `?theme=` links.

## 0.1.2 — 2026-11-27

Map tiles switched to OpenStreetMap.

## 0.1.1 — 2026-11-27

Review fixes: sheets, demo reset, sign-out, photo picks, crew refetch, map fit.

## 0.1.0 — 2026-11-27

First build: schema, RPCs and seed; customer booking with a live tracker; crew radar and job
execution; chat; scope adjustments; simulated checkout; demo tools; PWA.
