# 0.8.1 — database interface (simulation findings)

Migration: `supabase/migrations/20261204000023_sim_findings.sql`. Tests: `tests/sim-findings.sql`.
Contract between the database and the UI for 0.8.1. Kept in step with the migration.
Everything in the earlier interface files still holds unless this file says otherwise.

Conventions (unchanged): arguments are passed by name exactly as written; errors are plain
`raise exception` messages meant for the user (PostgREST `message`) with a custom `code`
where one is listed, and sometimes a machine-readable `details`; **client** = callable with a
signed-in user's token; nothing here is callable by `anon`.

New error codes (0.8.0 used none; `CS001`–`CS011` are taken):

| code | meaning | raised by |
| --- | --- | --- |
| `CS012` | the cleaner already holds a clean whose arrival window overlaps | `accept_job`, `assign_job`, `reschedule_job` |
| `CS013` | too early to record a no-show | `report_no_show` |
| `CS014` | photos missing at submit | `submit_job` (and `complete_job`) |

No signature of an existing function changes. No TypeScript type has to change for items 1–4;
items 5 and 6 add functions (types below).

## 1. Scope change keeps the booked pay rate (no client change)

`respond_scope_adjustment(p_adjustment_id, p_approve)`: same arguments, same result. On
approval the cleaner's payout becomes `crew_payout + round(price difference × booked pay rate, 2)`
where the booked pay rate comes from the job's stored quote (not today's rate card). The
screens need nothing new: `jobs.crew_payout` is still the number to show.

## 2. One cleaner, one clean per arrival window — `CS012`

Two cleans overlap when their arrival windows intersect: `[scheduled_window, scheduled_end)`,
a missing `scheduled_end` counts as 2 hours. Back-to-back windows (one ends when the next
starts) do **not** overlap. A cleaner "holds" a clean while it is `accepted`, `in_progress`
or `scope_adjustment_pending`. Submitted, touch-up, completed and cancelled cleans hold nothing.

| function | who | refused when | `message` | `details` |
| --- | --- | --- | --- | --- |
| `accept_job(p_job_id)` | cleaner | the caller holds an overlapping clean | `You already have a clean in this arrival window. Hand that one back first, or pick a different clean.` | id of the other clean |
| `assign_job(p_job_id, p_crew_id)` | owner | that cleaner holds an overlapping clean. No override: reassign the other clean first | `This cleaner already has a clean in this arrival window. Reassign that clean first, or choose another cleaner.` | id of the other clean |
| `reschedule_job(p_job_id, p_window, p_end)` | owner | the clean has a cleaner who holds another clean overlapping the **new** window | `The cleaner on this clean already has another clean in that arrival window. Choose another time, or reassign one of the two cleans first.` | id of the other clean |
| `reschedule_job(...)` | customer | same | `Your cleaner isn't free in that arrival window. Choose another time, or message us.` | none (the other clean is not theirs) |

- Un-assigning (`assign_job(job, null)`), `release_job`, and re-assigning the same cleaner to
  the clean they already hold are never refused.
- `list_assignable_crew()` is unchanged; it does not mark busy cleaners. To grey out a busy
  cleaner before the tap, use `crew_busy(p_job_id)` (owner, client): returns
  `[{ "crew_id": "…", "job_id": "…" }]`, one element per active cleaner who holds a clean
  overlapping this clean's window (`job_id` = that other clean). Optional; `assign_job` is the
  authority.
- Pairs that already overlap when the migration lands are left alone: both cleans can be
  started, finished, handed back and cancelled as before. Only *new* accepts, assignments
  and moves are checked.
- All other refusals of these three functions, their wording and their order are unchanged;
  the overlap is checked last. A clean that is both taken and overlapping answers
  `This job was already taken`.
- Two people acting at the same moment (two claims, a claim and an assignment, a move and a
  claim) are decided one after the other per cleaner: exactly one wins, the other gets `CS012`.

## 3. No-shows only from the start of the arrival window — `CS013`

`report_no_show(p_job_id, p_who)`, owner, unchanged signature and result (`void`).

| `p_who` | new rule | `message` |
| --- | --- | --- |
| `'customer'` | `now() >= jobs.scheduled_window` | `A customer no-show can only be recorded once the arrival window has started. To call this clean off before then, cancel it instead.` |
| `'crew'` | `now() >= jobs.scheduled_window` | `A cleaner no-show can only be recorded once the arrival window has started. Before then, unassign or reassign the clean instead.` |

The status checks come first, as before. The UI should disable / hide the two no-show buttons
while `Date.now() < scheduled_window` and offer "Cancel clean" (`owner_cancel_job`) or
"Unassign" (`assign_job(job, null)`) instead. Fee logic of 0.8.0 is untouched.

## 4. Submit needs a Before and an After photo for every room — `CS014`

`submit_job(p_job_id)` (and its alias `complete_job`), cleaner. Unchanged result.

- A room **has a Before photo** when `job_rooms.crew_before_photo_url` is set **or** a
  `job_photos` row with `stage = 'before'` exists for the room.
- A room **has an After photo** when `job_rooms.crew_after_photo_url` is set (as before).
- First submit (`status = 'in_progress'`): every room needs both.
- Re-submit after a touch-up (`status = 'touch_up'`): only the After photos are checked, as
  before. A Before photo cannot be taken of a room that was already cleaned.
- `message` names what is missing, rooms in `sort_order`, at most three names per kind, e.g.
  `Add a Before photo for Kitchen, Bathroom 1 and 2 more rooms, and an After photo for Kitchen before you submit.`
- `details` is JSON text: `{"before":["<room id>",…],"after":["<room id>",…]}` (all rooms, not
  capped). The old message `N room(s) still need an After photo` is gone.
- Cleans already `in_progress` when the migration lands: `crew_update_room(p_room_id,
  p_before_url => …)` and `add_job_photo(room, 'before', …)` both accept a Before photo in
  `in_progress`, `scope_adjustment_pending` and `touch_up`, also for a room that already has
  its After photo. So such a cleaner adds the Before photos and submits. The crew screen must
  enable Submit on the same rule (both photos per room in `in_progress`).

## 5. Paged lists

All three return the same envelope. `rows` are whole `jobs` rows (every column the screens
read today, numerics as JSON numbers) **without `quote` and `booking_request_hash`**, plus the
extra keys listed. Fetch the single full row (`from('jobs').select('*').eq('id', id)`) when a
sheet needs `quote.lines` or when a deep link names a job that is not in the loaded pages.

```ts
type Page<Row> = { rows: Row[]; has_more: boolean;
                   next_before: string | null; next_before_id: string | null };
```

To get the next page pass `next_before` / `next_before_id` back as `p_before` /
`p_before_id` with the **same** other arguments (both are `null` on the last page). Pages
never repeat or skip a row that was there throughout, also when many cleans share the same
time. `p_limit` is clamped to 1–100 (`null` = the default). On a realtime change, reload from
the first page (and the counts); do not try to patch a loaded page.

Measured on the simulated demo data (609 cleans, local PostgreSQL 16, as the signed-in user):
`owner_jobs_page()` first page 2.5–4.6 ms and 45 kB of JSON (the old `select *` of every job:
3 ms in the database but 1.5 MB on the wire), a deep page with a status 2.5 ms, a search
1.5–3.7 ms, `owner_jobs_counts()` 1.1–1.5 ms, `crew_jobs_page('completed')` 2.5 ms,
`crew_earnings_summary()` 1.3 ms, `customer_jobs_page('past')` 5 ms (rooms included).
Search is a plain case-insensitive scan (`pg_trgm` is not installed): fine at thousands of
cleans, to be revisited at tens of thousands.

### `owner_jobs_page(...)` — client, owner only (`Owners only` otherwise)

```
owner_jobs_page(p_status text default null, p_search text default null,
                p_from date default null, p_to date default null,
                p_before timestamptz default null, p_before_id uuid default null,
                p_limit int default 30) returns jsonb   -- Page<OwnerJobRow>
```

- `p_status`: `null` or `'all'` = every status; `'active'` = accepted, in_progress,
  scope_adjustment_pending, pending_review, touch_up; or one job status. Anything else:
  `Unknown status filter`.
- `p_search`: trimmed, case-insensitive substring of the customer's name, the address or the
  cleaner's name. `null` / empty = no search. Longer than 100 characters: cut to 100.
  `%` and `_` are matched literally.
- `p_from` / `p_to`: inclusive local dates (America/Detroit) of `scheduled_window`.
- Order: `scheduled_window desc, id desc`. The cursor is (`scheduled_window`, `id`) of the
  last row.
- Extra keys per row: `customer_name`, `customer_plan` (the customer's `subscription_plan`),
  `crew_name` (null when unassigned). With these the screen no longer needs its second
  `profiles` query.

### `owner_jobs_counts(p_search text default null, p_from date default null, p_to date default null)` — client, owner only

Same `p_search` / `p_from` / `p_to` meaning as above. Returns

```json
{ "all":    { "count": 609, "value": 151234.50, "payout": 113000.25, "take": 38234.25, "deposit": 70000.00 },
  "active": { "count": 14,  "value": …, "payout": …, "take": …, "deposit": … },
  "by_status": { "open": { "count": 3, "value": …, "payout": …, "take": …, "deposit": … },
                 "completed": { … }, "cancelled": { … } } }
```

- `count` is the tab badge. `by_status` only has statuses that occur.
- The three header totals for the selected tab are that tab's `value` (Value), `payout`
  (Crew payouts) and `take` (Business take = value − payout). As on the screen today,
  cancelled cleans are left out of the money in `all`; `by_status.cancelled` carries its own
  sums in case that tab is selected (today's screen shows zero there: use 0 for that tab to
  keep the behaviour).

### `crew_jobs_page(...)` — client, a cleaner's own cleans

```
crew_jobs_page(p_group text default 'current', p_before timestamptz default null,
               p_before_id uuid default null, p_limit int default 30) returns jsonb
```

- `p_group = 'current'`: accepted, in_progress, scope_adjustment_pending, pending_review,
  touch_up, ordered `scheduled_window asc, id`. Not paged (it is bounded by what one person
  can hold): all rows, at most 200, `has_more` false unless the cap was hit.
- `'completed'`: ordered by `sort_at desc, id desc` with `sort_at = coalesce(approved_at,
  completed_at, submitted_at, updated_at)` (the screen's `earnedAt`). Paged.
- `'cancelled'`: `sort_at = coalesce(cancelled_at, updated_at)`, same order. Paged.
- Extra keys per row: `sort_at`, `room_count` (replaces `job_rooms(count)`), `customer_name`
  (what `people_names()` gives a cleaner for that customer).
- Anyone who is not a cleaner gets `Only crews can list their jobs` (a cleaner who was
  switched off still reads their own lists). Another `p_group`: `Unknown list`.

### `crew_earnings_summary()` — client, a cleaner's own money

```json
{ "total": 8123.40, "clean": 7800.00, "travel": 123.40, "tips": 200.00,
  "week": 512.00, "pending": 157.78, "completed_count": 116, "pending_count": 1,
  "days": [ { "day": "2026-11-28", "total": 0 }, … 7 elements, oldest first, today last ] }
```

Definitions are the screen's: `total` = Σ (crew_payout + tip_amount) over completed cleans;
`clean` = Σ max(0, crew_payout − travel_fee_cleaner); `travel` = Σ travel_fee_cleaner;
`tips` = Σ tip_amount; `week` = the same as `total` for cleans earned since Monday 00:00
(America/Detroit); `pending` = Σ crew_payout of pending_review cleans; `days` = earned per
local day for the last 7 days. "Earned at" = `coalesce(approved_at, completed_at, submitted_at)`.
The list under the summary is `crew_jobs_page('completed', …)`; the pending rows are in
`crew_jobs_page('current')`.

### `customer_jobs_page(...)` — client, a customer's own cleans

```
customer_jobs_page(p_group text default 'current', p_before timestamptz default null,
                   p_before_id uuid default null, p_limit int default 20) returns jsonb
```

- `'current'`: every status except completed and cancelled, ordered `scheduled_window asc,
  id`; not paged (cap 200).
- `'past'`: completed and cancelled, ordered `scheduled_window desc, id desc`; paged.
- Extra key per row: `job_rooms` = the job's rooms, whole rows, ordered by `sort_order`
  (what `select('*, job_rooms(*)')` gives today), and `sort_at` (= `scheduled_window`).
- Signed out: `Sign in first`. Another `p_group`: `Unknown list`. Someone with no cleans of
  their own gets empty lists.

### TypeScript

```ts
type Page<Row> = { rows: Row[]; has_more: boolean; next_before: string | null; next_before_id: string | null };
type ListJob = Omit<Job, "quote">;                       // quote is not in list rows
type OwnerJobRow = ListJob & { customer_name: string | null; customer_plan: string | null; crew_name: string | null };
type CrewJobRow = ListJob & { sort_at: string; room_count: number; customer_name: string | null };
type CustomerJobRow = ListJob & { sort_at: string; job_rooms: JobRoom[] };
type Money = { count: number; value: number; payout: number; take: number; deposit: number };
type OwnerJobsCounts = { all: Money; active: Money; by_status: Partial<Record<JobStatus, Money>> };
type CrewEarnings = { total: number; clean: number; travel: number; tips: number; week: number; pending: number;
                      completed_count: number; pending_count: number; days: { day: string; total: number }[] };
type DemoCastMember = { id: string; email: string; name: string; role: "crew" | "customer"; tag: string;
                        description: string; signin_ready: boolean };
```

Numbers in rows are JSON numbers already (no `normalizeJob` string handling needed, though it
does no harm).

What was unbounded before 0.8.1 (measured on the simulated data, see the migration header):
owner Jobs (all jobs), cleaner My Jobs and Earnings (every clean the cleaner ever had),
customer My Cleans and Home (`useMyJobs`: every clean with all its rooms). The cleaner home
screen (open cleans, own active cleans, today's completed) is already bounded.

## 6. Demo only: view the demo as a simulated person

### `demo_cast()` — client

Callable by a signed-in demo account (email ending `@clearsweep.demo`: the seats, and the
simulated people themselves, so the picker keeps working after a switch). Anyone else:
`Demo accounts only`. On a live database (`app_settings.live = true`): `Not available on a
live site`. Returns `[]` when the simulator schema is not installed or holds no people.

```json
[ { "id": "…", "email": "sim+901@clearsweep.demo", "name": "Umar Quintero", "role": "crew",
    "tag": "busiest_cleaner", "description": "Cleaner · 98 cleans done · 5 on the calendar · working today",
    "signin_ready": true },
  { "id": "…", "email": "sim+003@clearsweep.demo", "name": "Caleb Gallagher", "role": "customer",
    "tag": "plan_member", "description": "Premium plan member · 26 cleans · 1 coming up",
    "signin_ready": true } ]
```

- At most 12 people, cleaners first, in a fixed order of kinds (a kind nobody fits is left
  out; on today's demo data 11 come back). `role` is `crew` or `customer`. About 50 ms (it
  compares password hashes): call it when the picker opens, not on every page.
- `tag` (stable, one per person; pick the icon from it): `busiest_cleaner`, `cleaner_today`
  (has a clean in progress or due today), `new_cleaner`, `plan_member`, `touch_up`
  (a clean in touch-up), `review_waiting` (walk-through waiting), `scope_change`
  (a price change waiting for their answer), `upcoming` (clean on the calendar),
  `cancelled` (has a cancelled clean), `regular` (most cleans, no plan).
- `signin_ready`: the account's password is the demo password. Show only people with `true`
  (or show the rest disabled with "not enabled on this database").
- Sign in exactly like a seat: `signInWithPassword({ email, password: DEMO_PASSWORD })`.
  To come back, sign in to a seat the same way. `AuthProvider` has a fixed `DEMO_ACCOUNTS`
  map keyed by seat; a simulated person needs a sign-in by email (new function or a widened
  one). `reset_demo()` is refused for simulated people (they are not the demo owner's seat
  set: it raises as for any non-demo user today), so hide "Reset demo" while viewing as one.

### Making the simulated accounts sign-in-able (run by the lead, not the UI)

- New runs: `sim.setup()` now gives every simulated account the demo password by default
  (`password => null` restores the old random one).
- The demo database as it is today (history created before 0.8.1, random passwords): after
  migration 23, run the file `supabase/sim/enable-signin.sql` once (it adds the function to
  the existing `sim` schema; `install.sql` cannot be re-run while the history is in place),
  then `select sim.enable_signin();`. Until then `demo_cast()` lists the people with
  `signin_ready: false`. It refuses on a live database. Nothing else has to be re-run: the
  migration changes no existing row, and the old `sim.check()` still passes.
- Safety: `go_live()` now locks every remaining `@clearsweep.demo` account (random password,
  banned), so a simulated account can never be a way into a live site.
