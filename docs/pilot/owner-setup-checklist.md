# ClearSweep pilot — what Travis and his partner set up

Claude builds and tests the app. These are the accounts, keys and decisions only you can
provide. Nothing here needs code. Do them in this order; items 1–5 unblock phase 1 going live.

## Needed for phase 1 (accounts, privacy, real addresses)

1. **Domain.** Buy one (e.g. clearsweep.app or a BrightClean domain). Used for the live site
   and for sending email that doesn't land in spam.
2. **Production Supabase project.** In the Supabase dashboard create a new project named
   `clearsweep-live` on a paid plan (so it never pauses and has daily backups). Region: East US.
   Tell Claude when it exists; Claude runs the migrations.
3. **Production Vercel project.** Claude can create `clearsweep-live` and connect the domain
   once item 1 is done. Environment variables Claude will ask you to paste in Vercel
   (Project → Settings → Environment Variables):
   - `NEXT_PUBLIC_APP_MODE` = `live`
   - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (from the new project)
   - `GEOAPIFY_API_KEY` (item 4)
4. **Address lookup key.** Create a free Geoapify account (geoapify.com), create an API key,
   add it in Vercel as `GEOAPIFY_API_KEY`. Do not paste it into chat.
5. **Email sender.** Create a Resend account (resend.com), verify the domain from item 1, then
   in Supabase → Authentication → Emails → SMTP settings enter Resend's SMTP details. Without
   this, Supabase only sends a handful of test emails per hour.
   In Supabase → Authentication → URL configuration set the Site URL to the live domain.
   Turn on "Leaked password protection" in Authentication → Policies (needs the Supabase Pro plan,
   $25 a month; on Free, the minimum length of 10 below is the protection).
6. **Owner account.** Claude locks the demo accounts in the production database before the
   live site points at it. Then she signs up on the live site with her real email and confirms
   it. Tell Claude the email; Claude runs the one-time `go_live` step that makes her the owner
   and wipes everything demo-related from the production database.
6a. **Two-step sign-in.** After the owner account exists, open the account menu on the live site,
   Two-step sign-in, Turn on, and scan the QR code with an authenticator app. From then on every
   owner sign-in asks for the 6-digit code. Keep a second way to reach Supabase: if the phone is
   lost, the factor is removed in Supabase → Authentication → Users.
7. **Supabase Auth settings** (Authentication → Policies / URL configuration): minimum
   password length 10, email confirmation on, and add `/login`, `/reset-password` and
   `/invite/*` on the live domain to the redirect allow-list.

## Needed for phase 2 (running the business)

7. **Her real numbers.** Base deep-clean price, add-ons, plan prices and discounts, deposit %,
   cancellation window, service radius, travel fee, cleaner pay %. She can type these into the
   owner Pricing screen herself.
8. **Crew list.** Name and email for each cleaner to invite.
9. **Texting (optional, start early).** A Twilio account and business text registration. Carrier
   approval can take weeks.

## Needed for phase 3 (real payments)

10. **Stripe account** under BrightClean's legal business name with the business bank account.
    Finish Stripe's identity verification. Claude will ask for two keys to be pasted into
    Vercel; never into chat.
11. **Decision:** does BrightClean keep paying cleaners through its own payroll (assumed), or
    should the app pay cleaners directly?

## Needed before the first real customer (phase 4)

12. **Legal.** Terms of service, privacy policy and cancellation/refund policy reviewed by a
    lawyer (Claude drafts them). Confirm BrightClean's insurance covers jobs booked this way.
13. **Dry run.** Two or three crew members act as customers for a full clean before real
    clients are invited.

## Added in phase 2 (notifications) — all free tier

14. **Phone push alerts.** Claude generates the two VAPID keys; you paste them into Vercel as
    `NEXT_PUBLIC_VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, plus `VAPID_SUBJECT`
    (`mailto:` your email). On iPhone, each person must "Add to Home Screen" before turning
    alerts on.
15. **Email alerts.** Needs the Resend account and verified domain from item 5:
    `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL` (e.g. `ClearSweep <hello@yourdomain>`), `APP_URL`
    (the site address).
16. **Delivery hook.** `NOTIFY_SECRET` (any long random string) and `SUPABASE_SERVICE_ROLE_KEY`
    (Supabase → Project Settings → API) in Vercel. Then Claude runs
    `select private.set_notify_config('<site>/api/notify/dispatch', '<same secret>')` and
    enables the `pg_net` extension. Until then, alerts still show in the app's bell; they just
    aren't pushed or emailed.
