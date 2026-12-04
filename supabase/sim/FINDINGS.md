# What the six-month simulation turned up

Runs: seeds 42, 7 and 2026, 180 days each, about 22,000 app calls per run, on the local
PostgreSQL 16 with migrations 1 to 21 (v0.7.4). Simulated payments, demo database.

## Status since 0.8.1 (migration 20261204000023)

Findings 1 to 4 are fixed in the app, and the simulator now expects the fixes:

| finding | now |
| --- | --- |
| 1. scope change re-rates the payout | the booked payout stays; the difference is paid at the rate inside the clean's own quote. `sim.check()` requires it exactly |
| 2. two cleans in one window | refused with `CS012` (claim, assign, move); checked, and probed on day 75 |
| 3. early customer no-show | refused with `CS013` until the arrival window starts (cleaner no-shows too) |
| 4. After photos only | refused with `CS014`: a Before and an After photo for every room. An unticked checklist is still accepted |
| 6. two failing suites | all seven suites pass on migrations 1 to 23 |

Re-run on migrations 1 to 23, seeds 42, 7 and 2026: 39 of 39 checks, no unexpected error,
203 to 215 expected refusals. Findings 5, 7 (now with paged lists) and 8 stand as written.
The text below is the report as it was written against 0.7.4.

## Summary

- **No app function failed unexpectedly.** `sim.log` holds no `error` row in any run; about
  200 calls per run were refused, each by the rule that was expected to refuse it.
- All 36 rows of `sim.check()` hold in every run: money per job, the owner overview against
  plain sums, credits, recurring visits, photo and checklist completeness, timelines.
- **One real defect** was found (1 below), **three things the database allows** that the
  screens do not suggest (2 to 4), one side effect of the demo reset that matters once this
  data is in place (5), and two of the five existing SQL suites fail on `main` (6).
- Nothing is slow at this size (7).

Nothing had to be skipped: the simulator works around none of these.

## 1. Approving a scope change re-rates the cleaner's whole payout at today's pay rate

`respond_scope_adjustment()` recomputes `jobs.crew_payout` from the *current*
`rate_card.cleaner_pay_pct`:

```sql
crew_payout = round((v_sub + v_job.rush_fee) * rc.cleaner_pay_pct, 2) + v_job.travel_fee_cleaner
```

Every other number on a job is fixed when it is booked (`jobs.quote` keeps the rates of that
day). If the owner changes the cleaner pay rate between the booking and a scope change, the
approval applies the new rate to the entire job, not just to the added amount. In the
simulation this happens after the pay rise of day 131 (75% to 78%): cleans booked before it
whose scope change is approved after it pay 78% on everything. With a pay cut it takes money
away from a cleaner for work already agreed.

Reproduction on a freshly reset demo (rolled back). A $10 scope increase, approved after the
owner lowered cleaner pay from 75% to 60%, moves the payout of a $729 clean from $546.75 to
$443.40:

```sql
begin;
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true); -- Jordan
select accept_job('aaaaaaaa-0000-4000-8000-000000000003');   -- Maria's baseline: price 729.00, payout 546.75
select start_job('aaaaaaaa-0000-4000-8000-000000000003');
select set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated"}', true); -- owner
select save_rate_card('{"cleaner_pay_pct": 0.60}', (select updated_at from rate_card));
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
select request_scope_adjustment('aaaaaaaa-0000-4000-8000-000000000003', 739, 400, 'ten dollars more') as adj \gset
select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}', true); -- Maria
select respond_scope_adjustment(:'adj', true);
select estimated_price, crew_payout from jobs where id = 'aaaaaaaa-0000-4000-8000-000000000003';  -- 739.00 | 443.40
rollback;
```

Expected: the booked share kept, the difference paid at a defined rate (for example
`crew_payout + round((proposed_price - estimated_price) * pct, 2)`, with `pct` taken from the
job's quote). `sim.check()` accepts either rate for scope-changed cleans so the run stays
green; the row "price = clean + rush + travel; crew payout + business take = price" would
otherwise flag them.

## 2. One cleaner can hold two cleans in the same arrival window

Neither `accept_job()`, `assign_job()` nor `reschedule_job()` looks at the cleaner's other
cleans. A cleaner can claim a second clean for the very same window, the owner can assign
one, and a reschedule can move a clean on top of another. The simulator avoids this itself
(one clean per window, six hours apart, at most two a day), which is why the check "no
cleaner has two cleans in overlapping arrival windows" holds; the database would not have
stopped it. Tried and rolled back on day 75 of every run (`sim.log`, kind `observation`):

```sql
-- as the owner: move an open clean B onto the window of clean A, which cleaner C has accepted
select reschedule_job(:b, (select scheduled_window from jobs where id = :a), (select scheduled_end from jobs where id = :a));
-- as cleaner C
select accept_job(:b);   -- succeeds
```

Whether to refuse or only warn is a product decision; today there is neither.

## 3. A customer no-show can be recorded days before the clean

`report_no_show(job, 'customer')` checks the status (assigned or started) but not the time.
On a clean three days away it cancels the clean and keeps the deposit. Owner-only, so it
takes a mis-tap rather than an attacker; there is no undo.

```sql
-- as the owner, on an assigned clean scheduled for later this week
select report_no_show(:job, 'customer');   -- succeeds: cancelled, deposit kept
```

## 4. Only After photos are required to submit a clean

`submit_job()` refuses while a room has no After photo and checks nothing else: no Before
photo, checklist entirely unticked is accepted (the crew screen enables Submit on the same
rule, so this looks intended). It means "every completed clean has before + after photos and
a finished checklist" is true of the simulated data because the simulated cleaners do it,
not because the app enforces it. `crew_update_checkpoints()` also stores whatever array it is
sent.

## 5. "Reset demo" deletes simulated data it does not own

`reset_demo()` (demo menu; also the e2e suite's teardown) runs
`delete from crew_vetting where true`, `delete from job_owner_notes where true`,
`delete from crew_invites where invited_by = <demo owner>` and switches the vetting
requirement off. With only the seven demo seats in the database that is exact. With the
simulated history in place, one press removes the eight cleaners' checks, all owner notes
(about 50) and the two pending invites. Jobs, people, photos, payments stay. Not a defect of
the app as shipped; worth knowing before somebody presses it.

## 6. Two of the five SQL suites fail on `main` with all 21 migrations

Unrelated to the simulator (nothing outside `supabase/sim/` is changed; the result is the
same on the untouched checkout):

| suite | on migrations 1 to 21 | why |
| --- | --- | --- |
| `tests/polish.sql` | passes | |
| `tests/pilot-operations.sql` | passes | |
| `tests/booking-workflow.sql` | passes | |
| `tests/pilot-payments.sql` | **fails** at "pay_ functions" | its exhaustive list of `pay_*` functions predates `pay_alert_owner()` (migration 21) |
| `tests/pilot-foundation.sql` | **fails** at `start_job(job)` | after `go_live()` it starts a clean days ahead, which migration 21 now refuses ("You can start this clean from 2 hours before its arrival window") |

With migrations 1 to 20 only (the existing `/tmp/p4db` harness) it is the other way round:
those two pass and `polish.sql` fails in `pay_clear_card`, because it already tests the 0.7.1
behaviour. Both are stale assertions in the tests, not defects in the functions.

## 7. Performance at this size

609 jobs, 4,780 rooms, 3,400 photos, 10,900 notifications, 1,160 payments, 75 profiles;
after `vacuum analyze`; `EXPLAIN ANALYZE` execution times on the local database, run as the
role and user the app would use:

| query | time |
| --- | --- |
| `owner_overview()` (owner) | 21 ms |
| `generate_recurring_visits()` (cron) | 8 ms |
| cleaner: own jobs with room counts (116 jobs) | 5.3 ms |
| owner: `select * from jobs order by scheduled_window desc` (all 609) | 4.5 ms |
| customer: own jobs with rooms embedded (28 jobs) | 2.4 ms |
| `quote_job()` | 1.9 ms |
| `list_crew()` | 1.3 ms |
| `people_names()` for 40 customers (cleaner) | 0.9 ms |
| `list_assignable_crew()` | 0.5 ms |
| owner: unread notification count | 0.4 ms |
| `notify_due()` / `auto_approve_due()` (cron) | 0.2 ms / 0.1 ms |
| cleaner: earnings list, open-jobs radar; one job's rooms / photos / payments / messages; bell (latest 31) | each under 0.3 ms |

Nothing needs attention yet. Two things grow with the business rather than with the screen:

- The owner's job list reads every job, whole rows, with no limit: 609 rows are about 0.9 MB
  of row data (each row carries its `quote` JSON, about 1 KB) before JSON encoding. Fast in
  the database, increasingly heavy on the wire.
- `owner_overview().demand` returns one element per job that was ever booked and not
  cancelled (51 kB of JSON here), and the function scans `jobs` ten times.

## 8. What simulated mode cannot show

In simulated payment mode a balance is paid the moment a clean is approved; no
`payment_tasks` row is ever written. Balance failures, automatic retries, the owner's retry /
paid offline / write-off, unpaid balances and failed plan-visit deposits can therefore not
occur, and the "unpaid" lists stay empty however long the demo runs. The simulator calls the
four owner payment tools on finished cleans; each refuses as expected ("Nothing to retry",
"Nothing is owed on this clean", "Nothing to resolve on this clean", "Nothing to write
off"). Those screens can only be exercised against Stripe test mode.
