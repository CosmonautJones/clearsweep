# ClearSweep 0.7.0: first-pass polish after the live test

Source: a full real-site run on 2026-12-03 (Stripe test mode). Everything worked; these are the rough
edges it exposed. Live site: clearsweep-live.vercel.app (NEXT_PUBLIC_APP_MODE=live, payments_mode=stripe).
Demo (clearsweep.vercel.app, simulated) must stay unchanged: the e2e suite in tests/e2e depends on its labels.

Global rules
- Version 0.7.0 in src/lib/version.ts and package.json.
- Migration file: supabase/migrations/20261203000020_polish.sql. Migration 19 is APPLIED on both
  databases: never edit 1-19. Security model of 15-19 holds: no default function grants (an event trigger
  strips PUBLIC execute), tables select-only for `authenticated`, writes via SECURITY DEFINER RPC with
  explicit `grant execute ... to authenticated` (or service_role only for pay_*), every UPDATE/DELETE has a WHERE.
- Plain, truthful copy. No demo wording in live mode. 16px inputs on touch. No sideways scroll at 320px.
- Check every third-party API against current docs (Context7 or docs.stripe.com) and the installed types.
- Commits: no attribution lines.

## A. Database (agent DB) — owns supabase/**, tests/*.sql, docs/superpowers/specs/polish-db-interface.md
1. Cleaner vetting. Table `crew_vetting` (crew_id pk → profiles, id_checked bool, background_checked bool,
   insured bool, note text ≤500, checked_by uuid, checked_at timestamptz). Owner RPCs
   `owner_set_crew_vetting(p_crew_id, p_id_checked, p_background_checked, p_insured, p_note)` and it appears in
   whatever the owner Crew screen already reads (extend the existing list function or add `owner_crew_vetting()`).
   Gate: `app_settings.require_crew_vetting boolean default false`; when true, accept_job / assign_job refuse a
   cleaner whose id_checked AND background_checked are not both true, with a clear message. Owner RPC
   `owner_set_require_vetting(p_on boolean)`. Customers and crew can read only a safe summary for the cleaner on
   their own job: `job_cleaner_badges(p_job_id)` → {id_checked, background_checked, insured, checked_at}; never the note.
2. Card removal. `pay_clear_card(p_user uuid)` (service_role only): refuses with a clear message while the user has
   any payment task queued/processing/failed-unknown or a job in open/accepted/in_progress/pending_review with
   payments_mode='stripe', or an active plan (message says to pause the plan first); otherwise clears card_brand,
   card_last4, card_consent_at. Returns the stripe customer id so the route can detach the payment method.
3. Booking horizon. `rate_card.max_days_ahead integer default 90` (validated 14..365, owner-editable through the
   existing rate RPC); confirm/prepare/reschedule refuse a window further out with message
   'Pick a date within the next N days'. Expose N wherever the client already reads the rate card.
4. Invites by email. `crew_invites.emailed_at timestamptz`; service-role function
   `pay_`-style naming is wrong here: use `invite_mark_emailed(p_invite_id uuid)` (service_role only) and
   `invite_for_email(p_owner uuid, p_invite_id uuid)` (service_role only) returning {email, full_name, token?}.
   If the raw token is not stored (only its hash), say so in the interface doc and instead let
   `create_crew_invite` keep returning the link once so the route that creates the invite also sends it.
5. Saved-card checkout support if the payments agent needs it (they will say what in their needs doc):
   prepare/finalize must keep working when the client pays with the card on file.
6. SQL tests `tests/polish.sql` in the style of tests/pilot-payments.sql; all five suites must pass on 15-20.
   Local Postgres: socket /tmp/pglocal port 54329 db cs; harness /tmp/p3db/run.sh (W=<worktree>).

## B. Payments (agent PAY) — owns src/app/api/checkout/**, src/app/api/payments/**, src/lib/payments/**,
##    src/components/checkout/**, scripts/stripe-testmode.md, docs/superpowers/specs/polish-pay-*.md
1. BUG: the Payment Element shows a "Bank" tab ("$5 back") and "Secure, fast checkout with Link" although the
   Elements options carry allowedPaymentMethodTypes ['card'] (StripeCheckout.tsx, CardSheet.tsx) and the server
   intents carry allowed_payment_method_types ['card'] (API 2026-11-18.endive, stripe-js 10.4, react-stripe-js 7.1).
   Find out from current docs why and make the form card-only (likely Link: wallets/link options, or the account's
   Link settings; check). If part of it can only be switched off in the Stripe dashboard, say exactly where in
   scripts/stripe-testmode.md and make the code as strict as it can be. Wallets (Apple/Google Pay) stay off for now.
2. Card on file at checkout. When the customer has a saved card (profiles.card_last4 + stripe customer), checkout
   offers "Pay with Visa •••• 4242" as the default and "Use a different card". Paying with the saved card must still
   be an on-session, customer-confirmed payment (3-D Secure can appear). The amount still comes only from the
   database; idempotency and the request-id lifecycle are unchanged; consent box still required.
3. Remove card. Account sheet: "Remove card" with a confirm. Route detaches the payment method in Stripe and calls
   pay_clear_card; shows the database's refusal message when blocked. One card on file: saving a new card detaches
   the old payment method in Stripe.
4. Keep every existing test green; add tests; the fake Stripe must model whatever you rely on.

## C. Experience (agent UX) — owns everything else under src/**, tests/tour/**, supabase/email-templates/**
1. Calendar. WindowPicker gets a "More dates" control at the end of the day strip opening a month calendar sheet
   (accessible grid, keyboard and touch, Detroit time, days with no open window disabled, capped at
   rate_card.max_days_ahead, default 90). Used by booking and both reschedule sheets. Demo labels unchanged.
2. Roles made clear. Sign-up page: one line that this is for booking a clean and that cleaners join from an invite.
   Live landing: "Get started" reads as booking. Customer home never changes for customers.
3. Invite landing. Opening /invite/<token> while signed in with the invited email goes straight to accept; signed in
   as a different email explains which account is signed in and offers "Switch account"; signed out → sign-up/login
   prefilled, returning to the invite after email confirmation.
4. Confirmation while signed in as someone else: after an email confirm link, if the session belongs to a different
   account, say so and offer to switch instead of silently landing in the old account.
5. Invite emails. When the owner creates an invite the app emails it (branded template in supabase/email-templates
   style) and still shows the link as a fallback. Sending: a small server module that uses SMTP when
   SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/EMAIL_FROM are set (nodemailer) or Resend when RESEND_API_KEY is set;
   neither → no email, UI says so truthfully. Never log secrets or message bodies. Rate-limit per owner.
   Remove the "coming soon" line when sending is configured.
6. Owner first steps: on an owner overview with no jobs, a short checklist (set prices, check the hub address, invite
   a cleaner) that disappears once each is done.
7. Vetting UI: owner Crew screen shows and edits the checklist per cleaner and the "require vetting" switch;
   customer job page shows the cleaner's badges ("ID checked · Background checked") when present.
8. Auth pages on wide screens: the red header should not float as a phone-width block; make login, sign-up, reset
   and invite look intentional at ≥768px without changing the phone layout.
9. Pricing screen: "Days ahead customers can book" field (max_days_ahead).

Seams: agents write their interface docs early (first commit) and read each other's:
/home/claude/wt4-db/docs/superpowers/specs/polish-db-interface.md,
/home/claude/wt4-pay/docs/superpowers/specs/polish-pay-contract.md (+ polish-pay-needs.md).
