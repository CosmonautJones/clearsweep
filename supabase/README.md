# ClearSweep database (v0.4.0)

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

## Apply to a fresh project

**Supabase CLI:**

```sh
supabase link --project-ref <your-project-ref>
supabase db push
```

**Or in the dashboard:** open the SQL Editor and run each file in timestamp order through `20261129000015`.

`20261127000008` enables `pg_cron` and schedules `public.auto_approve_due()` every 10 minutes (job `clearsweep-auto-approve`, `*/10 * * * *`). It finalizes jobs left in `pending_review` past their `auto_approve_at`.

## Demo accounts

All demo accounts use the password `clearsweep-demo`.

| Role | Email | Password |
| --- | --- | --- |
| Customer (first clean) | `new@clearsweep.demo` | `clearsweep-demo` |
| Customer | `customer@clearsweep.demo` | `clearsweep-demo` |
| Customer (new client, Brighton) | `priya@clearsweep.demo` | `clearsweep-demo` |
| Crew | `crew@clearsweep.demo` | `clearsweep-demo` |
| Owner (BrightClean) | `owner@clearsweep.demo` | `clearsweep-demo` |

Signed-in demo accounts can use **Demo settings → Reset demo data** to restore the seeded jobs and hub. The reset clears jobs belonging to the demo customers, including Sam. Other customers’ jobs and owner rate-card edits are preserved.

## Access rules (v0.4)

- **Roles.** Every sign-up is a `customer`, whatever the sign-up metadata says. A customer becomes `crew` only by accepting an owner's invite with the invited, confirmed email address (`accept_crew_invite`). `owner` is assigned only by `go_live()`. `profiles.role` and `profiles.crew_active` are not writable through the API.
- **Profiles.** A signed-in user reads their own profile row; the owner reads all. Other people's names come from `job_people(job_id)` and `people_names(ids)`.
- **Deactivated crew** (`set_crew_active(user, false)`) no longer see or accept open jobs and cannot go online, but keep access to the jobs already assigned to them.
- **Photos.** The `job-photos` bucket is private. Uploads go to `<user id>/...` and are stored in the database as `sb://job-photos/<object path>`; a reference must point into the caller's own folder. An object is readable by its uploader, the owner, and anyone who may view a job that references it (`can_view_photo`). Clients display photos through signed URLs.
- **Service area.** Quotes carry `serviceable` and `max_service_miles` (`rate_card.max_service_miles`, default 30, owner-editable 1–500). Booking outside the area fails with error code `CS005`.
- **Functions.** Signed-out visitors (`anon`) can execute exactly one function, `crew_invite_info(token)`. New functions in `public` get no `PUBLIC` / `anon` / `authenticated` execute privilege (default privileges plus the `clearsweep_lock_new_function` event trigger), so **every migration that adds an RPC must `grant execute ... to authenticated` explicitly.**

`tests/pilot-foundation.sql` and `tests/booking-workflow.sql` cover these rules; run them with `psql -v ON_ERROR_STOP=1` against a migrated, disposable **demo** database (both roll back).

## Production setup

Use a separate Supabase project from the demo. The migrations seed the demo accounts (public password, including a demo owner), so follow the order below exactly.

1. **Run the migrations** on the new project (`supabase db push`, or the SQL Editor in timestamp order through `20261129000016`).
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

   This deletes the seeded `@clearsweep.demo` accounts and their jobs, removes every invite and every crew/owner role granted before the switch, restores the default rate card and the single seeded hub, sets `app_settings.live` (which permanently disables `reset_demo()` and the `/demo/` illustration photos), and promotes that account to owner. Review the rate card and hub afterwards. It fails if the email has no confirmed account, cannot be called through the API, is a no-op when repeated with the same email, and refuses a different email once live.
5. **Storage.** The `job-photos` bucket is private; leave it that way. Photos are served through short-lived signed URLs.
6. **Auth settings.** Minimum password length 10, email confirmation on, leaked-password protection on, custom SMTP, Site URL = the live domain, redirect allow-list includes `/login`, `/reset-password` and `/invite/*`.

Crew members are then added from the app: the owner invites them by email (**Owner → Crew**), and they sign up with that address and accept the invite.
