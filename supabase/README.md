# ClearSweep database (v0.2.0)

`migrations/` reproduces the live Supabase database exactly (the SQL was taken verbatim from the project's applied migrations).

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

## v0.2 tables

| Table | Purpose |
| --- | --- |
| `rate_card` | Single-row (`id = 1`) BrightClean pricing config: base rates, flooring / condition multipliers, travel, deposit, cancellation, rush, cleaner pay, auto-approve window. Owners edit it via `update_rate_card()`. |
| `hubs` | Crew dispatch hubs; the nearest active hub sets the travel fee. Owners edit via `upsert_hub()`. |
| `subscription_plans` | Essential / Plus / Premium plans (maintenance discount, deep-clean credits, rush discount). |
| `job_photos` | Per-room, per-checkpoint photos (`customer`, `before`, `after` stages). |

## Apply to a fresh project

**Supabase CLI:**

```sh
supabase link --project-ref <your-project-ref>
supabase db push
```

**Or in the dashboard:** open the SQL Editor and run each file in order (0001 → 0009).

`20261127000008` enables `pg_cron` and schedules `public.auto_approve_due()` every 10 minutes (job `clearsweep-auto-approve`, `*/10 * * * *`). It finalizes jobs left in `pending_review` past their `auto_approve_at`.

## Demo accounts

All demo accounts use the password `clearsweep-demo`.

| Role | Email | Password |
| --- | --- | --- |
| Customer | `customer@clearsweep.demo` | `clearsweep-demo` |
| Customer (new client, Brighton) | `priya@clearsweep.demo` | `clearsweep-demo` |
| Crew | `crew@clearsweep.demo` | `clearsweep-demo` |
| Owner (BrightClean) | `owner@clearsweep.demo` | `clearsweep-demo` |

To reload the demo data (wipes all jobs, re-creates the Ypsilanti hub and re-seeds):

```sql
select reset_demo();
```

`reset_demo()` does **not** reset the rate card: any pricing changes made in the owner tools stay in place.
