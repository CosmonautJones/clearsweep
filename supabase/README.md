# ClearSweep database (v0.1.0)

`migrations/` reproduces the live Supabase database exactly (the SQL was taken verbatim from the project's applied migrations).

| File | Purpose |
| --- | --- |
| `20261127000001_schema.sql` | Tables, indexes, RLS, helper functions, triggers, realtime, `job-photos` bucket |
| `20261127000002_rpcs.sql` | Booking / job-lifecycle RPCs and grants |
| `20261127000003_demo_users_and_seed.sql` | Demo auth users, `reset_demo()`, initial seed |
| `20261127000004_lock_trigger_fn.sql` | Revokes execute on trigger functions |

## Apply to a fresh project

**Supabase CLI:**

```sh
supabase link --project-ref <your-project-ref>
supabase db push
```

**Or in the dashboard:** open the SQL Editor and run each file in order (0001 → 0004).

## Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Customer | `customer@clearsweep.demo` | `clearsweep-demo` |
| Crew | `crew@clearsweep.demo` | `clearsweep-demo` |

To reload the demo data (wipes all jobs and re-seeds):

```sql
select reset_demo();
```
