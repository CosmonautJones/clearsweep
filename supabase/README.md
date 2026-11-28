# ClearSweep database (v0.3.0)

Apply the SQL files in `migrations/` in timestamp order to a dedicated demo project.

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

## Core tables

| Table | Purpose |
| --- | --- |
| `rate_card` | Single-row (`id = 1`) BrightClean pricing config: base rates, flooring / condition multipliers, travel, deposit, cancellation, rush, cleaner pay, auto-approve window. Owners edit it via `save_rate_card(p, p_expected_updated_at)`. |
| `hubs` | Crew dispatch hubs; the nearest active hub sets the travel fee. Owners edit via `upsert_hub()`. |
| `subscription_plans` | Essential / Plus / Premium plans (maintenance discount, deep-clean credits, rush discount). |
| `job_photos` | Per-room, per-checkpoint photos (`customer`, `before`, `after` stages). |

## Apply to a fresh project

**Supabase CLI:**

```sh
supabase link --project-ref <your-project-ref>
supabase db push
```

**Or in the dashboard:** open the SQL Editor and run each file in timestamp order through `20261128000014`.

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
