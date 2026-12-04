-- 0.8.1: what the six-month simulation turned up (supabase/sim/FINDINGS.md).
--
--   1. A scope change no longer re-rates the cleaner's whole payout at today's pay rate: the
--      booked payout stays and the difference is paid at the rate the clean was booked at.
--   2. A cleaner cannot hold two cleans whose arrival windows overlap (accept, assign,
--      reschedule). CS012.
--   3. A no-show can only be recorded from the start of the arrival window. CS013.
--   4. A clean is submitted with a Before and an After photo for every room. CS014.
--   5. Paged, searchable job lists for the owner, the cleaner and the customer.
--   6. Demo only: a list of simulated people to view the demo as.
--
-- Nothing here is retroactive. No row is rewritten: no job's price, payout, status or photos
-- change when this file is applied, and nothing changes afterwards for a clean that is already
-- completed. Pairs of cleans that already overlap are left alone (no constraint is added; the
-- rule is checked when a cleaner is put on a clean or an assigned clean is moved).
--
-- Money terms after booking, audited for finding 1 (latest definitions, migrations 1 to 22):
--   respond_scope_adjustment  used rate_card.cleaner_pay_pct           fixed here
--   reschedule_job            recomputes no money (no rush fee is added or removed)
--   cancel_job                free-cancellation hours from jobs.quote; fee from jobs.late_cancel_fee
--   report_no_show / owner_close_job / private.charge_cancel_fee      jobs.late_cancel_fee, kept deposit
--   tip_job                   no rate involved (cap from the clean's own price)
--   finalize_job              balance = price - deposit of the job
--   generate_recurring_visits prices a *new* visit at today's rates: that is its booking
-- Two non-money terms do read today's settings and are left as they are: submit_job takes the
-- walk-through deadline from rate_card.auto_approve_hours, and a customer's reschedule compares
-- the new time with rate_card.rush_hours.

-- ---------------------------------------------------------------------------
-- 1. Scope change: the booked pay rate
-- ---------------------------------------------------------------------------
-- The share of (clean + rush) that the cleaner was promised when the clean was booked. The
-- stored quote keeps the booked numbers even after a scope change; a job without a usable
-- quote falls back to its own columns. cleaner_pay_pct has three decimals, so the booked rate
-- is recovered exactly whenever rounding to three decimals reproduces the booked payout;
-- otherwise the plain ratio is used. Only a clean with nothing to divide by (clean + rush = 0)
-- falls back to today's rate card.
create function private.job_pay_pct(j public.jobs) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare v_base numeric; v_share numeric; v_pct numeric;
begin
  if jsonb_typeof(j.quote -> 'crew_payout') = 'number' and jsonb_typeof(j.quote -> 'clean_subtotal') = 'number' then
    v_base := (case when jsonb_typeof(j.quote -> 'full_value') = 'number' then (j.quote ->> 'full_value')::numeric else (j.quote ->> 'clean_subtotal')::numeric end)
              + case when jsonb_typeof(j.quote -> 'rush_fee') = 'number' then (j.quote ->> 'rush_fee')::numeric else 0 end;
    v_share := (j.quote ->> 'crew_payout')::numeric
               - case when jsonb_typeof(j.quote -> 'travel_fee_cleaner') = 'number' then (j.quote ->> 'travel_fee_cleaner')::numeric else 0 end;
  end if;
  if v_base is null or v_base <= 0 then
    v_base := j.clean_subtotal + j.rush_fee;
    v_share := j.crew_payout - j.travel_fee_cleaner;
  end if;
  if v_base is null or v_base <= 0 or v_share is null or v_share > v_base then
    return (select cleaner_pay_pct from rate_card where id = 1);
  end if;
  v_pct := v_share / v_base;
  if round(v_base * round(v_pct, 3), 2) = round(v_share, 2) then v_pct := round(v_pct, 3); end if;
  return least(1, greatest(0, v_pct));
end $$;
revoke all on function private.job_pay_pct(public.jobs) from public, anon, authenticated;

-- Unchanged from 20261130000018 except for the payout: the booked payout is kept and only the
-- change in the clean's subtotal is paid (or taken back) at the booked rate.
create or replace function public.respond_scope_adjustment(p_adjustment_id uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_job_id uuid; v_adj scope_adjustments%rowtype; v_job jobs%rowtype; v_sub numeric;
begin
  select job_id into v_job_id from scope_adjustments where id = p_adjustment_id;
  if v_job_id is null then raise exception 'Adjustment not found'; end if;
  select * into v_job from jobs where id = v_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  select * into v_adj from scope_adjustments where id = p_adjustment_id for update;
  if v_adj.id is null or v_adj.status <> 'pending' or v_job.status <> 'scope_adjustment_pending' then
    raise exception 'This request is no longer open';
  end if;
  update scope_adjustments set status = case when p_approve then 'approved' else 'rejected' end, responded_at = now()
  where id = v_adj.id;
  if p_approve then
    v_sub := greatest(0, v_job.clean_subtotal + (v_adj.proposed_price - v_job.estimated_price));
    update jobs set estimated_price = v_adj.proposed_price, estimated_duration_mins = v_adj.proposed_duration_mins,
      clean_subtotal = v_sub,
      crew_payout = greatest(v_job.travel_fee_cleaner,
                             v_job.crew_payout + round((v_sub - v_job.clean_subtotal) * private.job_pay_pct(v_job), 2)),
      status = v_adj.prev_status
    where id = v_job.id;
  else
    update jobs set status = v_adj.prev_status where id = v_job.id;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. One cleaner, one clean per arrival window
-- ---------------------------------------------------------------------------
-- A cleaner holds a clean from the moment it is theirs until they submit it. Two cleans
-- overlap when [scheduled_window, scheduled_end) intersect (no end = 2 hours); windows that
-- only touch do not.
create index jobs_crew_window_idx on public.jobs (crew_id, scheduled_window) where crew_id is not null;

-- One transaction at a time decides about one cleaner's calendar. Always taken *after* the row
-- lock on the job being changed, so two callers can never wait on each other.
create function private.lock_crew_schedule(p_crew uuid) returns void
language sql security definer set search_path = public as $$
  select pg_advisory_xact_lock(hashtextextended('crew_schedule:' || p_crew::text, 0));
$$;
revoke all on function private.lock_crew_schedule(uuid) from public, anon, authenticated;

-- The clean (other than p_job) that p_crew holds in a window overlapping the given one.
create function private.crew_window_conflict(p_crew uuid, p_job uuid, p_window timestamptz, p_end timestamptz) returns uuid
language sql stable security definer set search_path = public as $$
  select o.id from jobs o
  where o.crew_id = p_crew and o.id is distinct from p_job
    and o.status in ('accepted', 'in_progress', 'scope_adjustment_pending')
    and o.scheduled_window < coalesce(p_end, p_window + interval '2 hours')
    and coalesce(o.scheduled_end, o.scheduled_window + interval '2 hours') > p_window
  order by o.scheduled_window, o.id limit 1;
$$;
revoke all on function private.crew_window_conflict(uuid, uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- Unchanged from 20261203000020 except for the overlap rule (and the row lock it needs).
create or replace function public.accept_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_other uuid;
begin
  if not public.is_crew() then raise exception 'Only crews can accept jobs'; end if;
  if private.vetting_required() and not private.crew_cleared(auth.uid()) then
    raise exception using errcode = 'CS008',
      message = 'Your ID and background checks need to be on file before you can take a clean. Please contact BrightClean.';
  end if;
  select * into v_job from jobs where id = p_job_id and status = 'open' for update;
  if v_job.id is null then raise exception 'This job was already taken'; end if;
  perform private.lock_crew_schedule(auth.uid());
  v_other := private.crew_window_conflict(auth.uid(), v_job.id, v_job.scheduled_window, v_job.scheduled_end);
  if v_other is not null then
    raise exception using errcode = 'CS012', detail = v_other::text,
      message = 'You already have a clean in this arrival window. Hand that one back first, or pick a different clean.';
  end if;
  update jobs set status = 'accepted', crew_id = auth.uid(), accepted_at = now()
  where id = p_job_id and status = 'open';
  if not found then raise exception 'This job was already taken'; end if;
end $$;

-- Unchanged from 20261203000020 except for the overlap rule. The owner gets no override: the
-- other clean has to be reassigned first. Un-assigning is never refused, nor is naming the
-- cleaner who already has the clean.
create or replace function public.assign_job(p_job_id uuid, p_crew_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_other uuid;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean has already started'; end if;
  if p_crew_id is null then
    update jobs set crew_id = null, status = 'open', accepted_at = null
    where id = v_job.id and (crew_id is not null or status <> 'open');
    return;
  end if;
  -- Share lock: set_crew_active() cannot deactivate this cleaner between the check and the write.
  perform 1 from profiles where id = p_crew_id and role = 'crew' and crew_active for share;
  if not found then raise exception 'Choose an active crew member'; end if;
  if private.vetting_required() and not private.crew_cleared(p_crew_id) then
    raise exception using errcode = 'CS008',
      message = 'This cleaner''s ID and background checks are not both on file yet';
  end if;
  if v_job.crew_id is distinct from p_crew_id or v_job.status <> 'accepted' then
    perform private.lock_crew_schedule(p_crew_id);
    v_other := private.crew_window_conflict(p_crew_id, v_job.id, v_job.scheduled_window, v_job.scheduled_end);
    if v_other is not null then
      raise exception using errcode = 'CS012', detail = v_other::text,
        message = 'This cleaner already has a clean in this arrival window. Reassign that clean first, or choose another cleaner.';
    end if;
  end if;
  update jobs set crew_id = p_crew_id, status = 'accepted', accepted_at = now()
  where id = v_job.id and (crew_id is distinct from p_crew_id or status <> 'accepted');
end $$;

-- Unchanged from 20261203000020 except for the overlap rule: a clean that has a cleaner cannot
-- be moved onto another clean of that cleaner. Checked only when the window really changes.
create or replace function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer; v_other uuid;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or not (v_owner or v_job.customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be rescheduled'; end if;
  perform private.horizon_check(p_window);
  if not public.arrival_window_ok(p_window, p_end) then
    raise exception 'Choose a new arrival window';
  end if;
  if not v_owner then
    select rush_hours into v_rush from rate_card where id = 1;
    if v_job.scheduled_window < now() + make_interval(secs => 3600 * coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48))
       or p_window < now() + make_interval(hours => coalesce(v_rush, 24)) then
      raise exception 'Too close to the start to change online — message us instead';
    end if;
  end if;
  if v_job.crew_id is not null
     and (v_job.scheduled_window is distinct from p_window or v_job.scheduled_end is distinct from p_end) then
    perform private.lock_crew_schedule(v_job.crew_id);
    v_other := private.crew_window_conflict(v_job.crew_id, v_job.id, p_window, p_end);
    if v_other is not null then
      if v_owner then
        raise exception using errcode = 'CS012', detail = v_other::text,
          message = 'The cleaner on this clean already has another clean in that arrival window. Choose another time, or reassign one of the two cleans first.';
      end if;
      raise exception using errcode = 'CS012',
        message = 'Your cleaner isn''t free in that arrival window. Choose another time, or message us.';
    end if;
  end if;
  update jobs set scheduled_window = p_window, scheduled_end = p_end
  where id = v_job.id and (scheduled_window is distinct from p_window or scheduled_end is distinct from p_end);
  -- A reminder already sent for the old time must not stop the one for the new time.
  if p_window > now() + interval '24 hours' then
    delete from notifications where job_id = v_job.id and kind = 'visit_reminder';
  end if;
end $$;

-- For the owner's assign sheet: which active cleaners are not free for this clean's window,
-- and the clean that is in the way. assign_job() is the authority; this only saves a tap.
create function public.crew_busy(p_job_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id;
  if v_job.id is null then raise exception 'Job not found'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object('crew_id', x.id, 'job_id', x.other) order by x.id), '[]'::jsonb)
    from (select p.id, private.crew_window_conflict(p.id, v_job.id, v_job.scheduled_window, v_job.scheduled_end) as other
          from profiles p where p.role = 'crew' and p.crew_active) x
    where x.other is not null);
end $$;

-- ---------------------------------------------------------------------------
-- 3. No-shows: from the start of the arrival window
-- ---------------------------------------------------------------------------
-- Unchanged from 20261204000022 except for the time rule. Nobody is a no-show before the
-- window they were given has started: until then the owner cancels the clean (customer) or
-- unassigns / reassigns it (cleaner). The same moment for both, so the screen has one rule.
create or replace function public.report_no_show(p_job_id uuid, p_who text) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_line text;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_who is null or p_who not in ('crew', 'customer') then raise exception 'Choose crew or customer'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if p_who = 'crew' then
    if v_job.status <> 'accepted' or v_job.crew_id is null then
      raise exception 'A crew no-show can only be reported on an assigned clean that has not started';
    end if;
    if v_job.scheduled_window > now() then
      raise exception using errcode = 'CS013',
        message = 'A cleaner no-show can only be recorded once the arrival window has started. Before then, unassign or reassign the clean instead.';
    end if;
    v_line := 'Crew no-show: ' || coalesce((select nullif(full_name, '') from profiles where id = v_job.crew_id), 'unknown');
    insert into job_owner_notes (job_id, note) values (v_job.id, v_line)
    on conflict (job_id) do update
      set note = left(job_owner_notes.note, 2000 - char_length(excluded.note) - 1) || E'\n' || excluded.note,
          updated_at = now();
    update jobs set crew_id = null, status = 'open', accepted_at = null where id = v_job.id;
  else
    if v_job.status not in ('accepted', 'in_progress') then
      raise exception 'A customer no-show can only be reported on an assigned or started clean';
    end if;
    if v_job.scheduled_window > now() then
      raise exception using errcode = 'CS013',
        message = 'A customer no-show can only be recorded once the arrival window has started. To call this clean off before then, cancel it instead.';
    end if;
    perform public.owner_close_job(v_job.id, false, 'Customer no-show');
    perform private.charge_cancel_fee(v_job.id);
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Submit: a Before and an After photo for every room
-- ---------------------------------------------------------------------------
-- "Kitchen", "Kitchen and Hall", "Kitchen, Hall, Bath and 2 more rooms".
create function private.room_list(p_names text[]) returns text
language sql immutable set search_path = public as $$
  select case
    when n = 0 then ''
    when n = 1 then p_names[1]
    when n <= 3 then array_to_string(p_names[1:n - 1], ', ') || ' and ' || p_names[n]
    else array_to_string(p_names[1:3], ', ') || format(' and %s more room%s', n - 3, case when n - 3 = 1 then '' else 's' end)
  end
  from (select coalesce(cardinality(p_names), 0) as n) x;
$$;
revoke all on function private.room_list(text[]) from public, anon, authenticated;

-- Unchanged from 20261127000008 except for the photo rule. A Before photo is either the room's
-- own (crew_update_room) or one added to its gallery (add_job_photo); both are open to the
-- cleaner while the clean is in progress, so a clean that was started before this rule can
-- still get its Before photos. A touch-up is re-submitted on its After photos alone: the
-- rooms were already cleaned, there is no "before" left to photograph.
create or replace function public.submit_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_job jobs%rowtype; rc rate_card%rowtype; v_at timestamptz;
  v_before_ids uuid[]; v_before text[]; v_after_ids uuid[]; v_after text[];
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'touch_up') then raise exception 'Job is not in progress'; end if;
  select array_agg(r.id order by r.sort_order, r.id), array_agg(r.room_name order by r.sort_order, r.id)
    into v_after_ids, v_after
  from job_rooms r where r.job_id = p_job_id and r.crew_after_photo_url is null;
  if v_job.status = 'in_progress' then
    select array_agg(r.id order by r.sort_order, r.id), array_agg(r.room_name order by r.sort_order, r.id)
      into v_before_ids, v_before
    from job_rooms r
    where r.job_id = p_job_id and r.crew_before_photo_url is null
      and not exists (select 1 from job_photos p where p.room_id = r.id and p.stage = 'before');
  end if;
  if v_before_ids is not null or v_after_ids is not null then
    raise exception using errcode = 'CS014',
      detail = jsonb_build_object('before', coalesce(to_jsonb(v_before_ids), '[]'::jsonb),
                                  'after', coalesce(to_jsonb(v_after_ids), '[]'::jsonb))::text,
      message = 'Add '
        || case when v_before_ids is not null then 'a Before photo for ' || private.room_list(v_before) else '' end
        || case when v_before_ids is not null and v_after_ids is not null then ', and ' else '' end
        || case when v_after_ids is not null then 'an After photo for ' || private.room_list(v_after) else '' end
        || ' before you submit.';
  end if;
  select * into rc from rate_card where id = 1;
  v_at := now() + make_interval(hours => rc.auto_approve_hours);
  update job_rooms set is_completed = true, flagged = false where job_id = p_job_id;
  update jobs set status = 'pending_review', submitted_at = now(), auto_approve_at = v_at where id = p_job_id;
  return jsonb_build_object('job_id', p_job_id, 'payout', v_job.crew_payout, 'price', v_job.estimated_price,
    'duration_mins', round(extract(epoch from (now() - coalesce(v_job.started_at, now()))) / 60),
    'auto_approve_at', v_at, 'touch_up', v_job.status = 'touch_up');
end $$;

-- ---------------------------------------------------------------------------
-- 5. Paged lists
-- ---------------------------------------------------------------------------
-- Before this, three screens read whole tables for one person: the owner's Jobs (every job,
-- whole rows: 1.5 MB of JSON at 609 cleans), a cleaner's My Jobs and Earnings (every clean they
-- ever had) and a customer's cleans (every clean with all its rooms). The cleaner's home screen
-- was already bounded.
--
-- Measured on the simulated history (609 cleans, 75 people, local PostgreSQL 16, EXPLAIN
-- ANALYZE as the signed-in user): owner_jobs_page() first page 2.5-4.6 ms / 45 kB; a later
-- page within a status 2.5 ms; a search 1.5-3.7 ms; owner_jobs_counts() 1.1-1.5 ms;
-- crew_jobs_page('completed') 2.5 ms; crew_earnings_summary() 1.3 ms;
-- customer_jobs_page('past') 5 ms. An unfiltered page is one range scan of jobs_window_idx
-- (0.1 ms for the rows themselves). pg_trgm is not installed, so a search is a
-- case-insensitive scan over the cleans of the chosen tab and dates: 1.4 ms here.
--
-- Keyset order of the owner's and the customer's lists; the cleaner's and customer's own lists
-- start from their (already indexed) person.
create index jobs_window_idx on public.jobs (scheduled_window desc, id desc);
create index jobs_status_window_idx on public.jobs (status, scheduled_window desc, id desc);
create index jobs_customer_window_idx on public.jobs (customer_id, scheduled_window desc, id desc);

-- null / 'all' = no filter; 'active' = with a cleaner and not finished; else one status.
create function private.job_status_filter(p_status text) returns text[]
language plpgsql immutable set search_path = public as $$
begin
  if p_status is null or p_status = 'all' then return null; end if;
  if p_status = 'active' then
    return array['accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up'];
  end if;
  if p_status in ('open', 'accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up', 'completed', 'cancelled') then
    return array[p_status];
  end if;
  raise exception 'Unknown status filter';
end $$;
revoke all on function private.job_status_filter(text) from public, anon, authenticated;

-- '%term%' with the wildcards of LIKE taken literally; null when there is nothing to search.
create function private.search_pattern(p_search text) returns text
language sql immutable set search_path = public as $$
  select '%' || replace(replace(replace(s, '\', '\\'), '%', '\%'), '_', '\_') || '%'
  from (select nullif(left(btrim(coalesce(p_search, '')), 100), '') as s) x
  where s is not null;
$$;
revoke all on function private.search_pattern(text) from public, anon, authenticated;

-- A job row as the screens read it, without the two heavy columns no list shows.
create function private.job_json(j public.jobs) returns jsonb
language sql stable set search_path = public as $$
  select to_jsonb(j) - 'quote' - 'booking_request_hash';
$$;
revoke all on function private.job_json(public.jobs) from public, anon, authenticated;

create function public.owner_jobs_page(
  p_status text default null, p_search text default null, p_from date default null, p_to date default null,
  p_before timestamptz default null, p_before_id uuid default null, p_limit integer default 30
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_status text[]; v_pat text := private.search_pattern(p_search);
  v_from timestamptz := p_from::timestamp at time zone 'America/Detroit';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'America/Detroit';
  v_before timestamptz := coalesce(p_before, 'infinity');
  v_before_id uuid := coalesce(p_before_id, case when p_before is null then 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
                                                 else '00000000-0000-0000-0000-000000000000'::uuid end);
  v_rows jsonb; v_n integer; v_last jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  v_status := private.job_status_filter(p_status);
  select coalesce(jsonb_agg(x.row order by x.scheduled_window desc, x.id desc), '[]'::jsonb), count(*)
    into v_rows, v_n
  from (
    select j.scheduled_window, j.id,
           private.job_json(j) || jsonb_build_object('customer_name', c.full_name, 'customer_plan', c.subscription_plan,
                                                     'crew_name', w.full_name) as row
    from jobs j
    left join profiles c on c.id = j.customer_id
    left join profiles w on w.id = j.crew_id
    where (v_status is null or j.status = any (v_status))
      and (v_from is null or j.scheduled_window >= v_from)
      and (v_to is null or j.scheduled_window < v_to)
      and (j.scheduled_window, j.id) < (v_before, v_before_id)
      and (v_pat is null or c.full_name ilike v_pat or j.address ilike v_pat or w.full_name ilike v_pat)
    order by j.scheduled_window desc, j.id desc
    limit v_limit + 1) x;
  if v_n > v_limit then v_rows := v_rows - v_limit; end if;
  v_last := v_rows -> -1;
  return jsonb_build_object('rows', v_rows, 'has_more', v_n > v_limit,
    'next_before', case when v_n > v_limit then v_last -> 'scheduled_window' end,
    'next_before_id', case when v_n > v_limit then v_last -> 'id' end);
end $$;

-- Tab badges and header money for the same search and dates. Money in "all" leaves cancelled
-- cleans out, as the screen always has.
create function public.owner_jobs_counts(p_search text default null, p_from date default null, p_to date default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_pat text := private.search_pattern(p_search);
  v_from timestamptz := p_from::timestamp at time zone 'America/Detroit';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'America/Detroit';
  v_out jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  with g as (
    select j.status, count(*) as n, coalesce(sum(j.estimated_price), 0) as value,
           coalesce(sum(j.crew_payout), 0) as payout, coalesce(sum(j.deposit_amount), 0) as deposit
    from jobs j
    left join profiles c on c.id = j.customer_id
    left join profiles w on w.id = j.crew_id
    where (v_from is null or j.scheduled_window >= v_from)
      and (v_to is null or j.scheduled_window < v_to)
      and (v_pat is null or c.full_name ilike v_pat or j.address ilike v_pat or w.full_name ilike v_pat)
    group by j.status),
  t as (
    select 'all' as k, coalesce(sum(n), 0) as n,
           coalesce(sum(value) filter (where status <> 'cancelled'), 0) as value,
           coalesce(sum(payout) filter (where status <> 'cancelled'), 0) as payout,
           coalesce(sum(deposit) filter (where status <> 'cancelled'), 0) as deposit from g
    union all
    select 'active', coalesce(sum(n), 0), coalesce(sum(value), 0), coalesce(sum(payout), 0), coalesce(sum(deposit), 0)
    from g where status = any (private.job_status_filter('active')))
  select (select jsonb_object_agg(k, jsonb_build_object('count', n, 'value', value, 'payout', payout,
                                                         'take', value - payout, 'deposit', deposit)) from t)
         || jsonb_build_object('by_status',
              (select coalesce(jsonb_object_agg(status, jsonb_build_object('count', n, 'value', value, 'payout', payout,
                                                                           'take', value - payout, 'deposit', deposit)), '{}'::jsonb) from g))
    into v_out;
  return v_out;
end $$;

-- A cleaner's own cleans. 'current' is everything still theirs to do or waiting on the
-- customer (bounded by what one person can hold, capped at 200); 'completed' and 'cancelled'
-- are the history, newest first, paged.
create function public.crew_jobs_page(
  p_group text default 'current', p_before timestamptz default null, p_before_id uuid default null, p_limit integer default 30
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_before timestamptz := coalesce(p_before, 'infinity');
  v_before_id uuid := coalesce(p_before_id, case when p_before is null then 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
                                                 else '00000000-0000-0000-0000-000000000000'::uuid end);
  v_rows jsonb; v_n integer; v_last jsonb;
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'crew') then
    raise exception 'Only crews can list their jobs';
  end if;
  if p_group is null or p_group not in ('current', 'completed', 'cancelled') then raise exception 'Unknown list'; end if;
  if p_group = 'current' then
    v_limit := 200;
    select coalesce(jsonb_agg(x.row order by x.scheduled_window, x.id), '[]'::jsonb), count(*) into v_rows, v_n
    from (
      select j.scheduled_window, j.id,
             private.job_json(j) || jsonb_build_object('sort_at', j.scheduled_window,
               'room_count', (select count(*) from job_rooms r where r.job_id = j.id), 'customer_name', c.full_name) as row
      from jobs j left join profiles c on c.id = j.customer_id
      where j.crew_id = auth.uid()
        and j.status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up')
      order by j.scheduled_window, j.id
      limit v_limit + 1) x;
    if v_n > v_limit then v_rows := v_rows - v_limit; end if;
    return jsonb_build_object('rows', v_rows, 'has_more', v_n > v_limit, 'next_before', null, 'next_before_id', null);
  end if;
  select coalesce(jsonb_agg(x.row order by x.sort_at desc, x.id desc), '[]'::jsonb), count(*) into v_rows, v_n
  from (
    select s.sort_at, j.id,
           private.job_json(j) || jsonb_build_object('sort_at', s.sort_at,
             'room_count', (select count(*) from job_rooms r where r.job_id = j.id), 'customer_name', c.full_name) as row
    from jobs j
    cross join lateral (select case when p_group = 'completed'
                                    then coalesce(j.approved_at, j.completed_at, j.submitted_at, j.updated_at)
                                    else coalesce(j.cancelled_at, j.updated_at) end as sort_at) s
    left join profiles c on c.id = j.customer_id
    where j.crew_id = auth.uid() and j.status = p_group
      and (s.sort_at, j.id) < (v_before, v_before_id)
    order by s.sort_at desc, j.id desc
    limit v_limit + 1) x;
  if v_n > v_limit then v_rows := v_rows - v_limit; end if;
  v_last := v_rows -> -1;
  return jsonb_build_object('rows', v_rows, 'has_more', v_n > v_limit,
    'next_before', case when v_n > v_limit then v_last -> 'sort_at' end,
    'next_before_id', case when v_n > v_limit then v_last -> 'id' end);
end $$;

-- The numbers at the top of a cleaner's Earnings screen, as that screen has always worked them
-- out from the whole list. "Earned at" = approved, else completed, else submitted.
create function public.crew_earnings_summary() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'America/Detroit')::date;
  v_week timestamptz := date_trunc('week', now() at time zone 'America/Detroit') at time zone 'America/Detroit';
  v_out jsonb;
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'crew') then
    raise exception 'Only crews can list their jobs';
  end if;
  with mine as (
    select j.status, j.crew_payout, j.tip_amount, j.travel_fee_cleaner,
           coalesce(j.approved_at, j.completed_at, j.submitted_at) as earned_at
    from jobs j where j.crew_id = auth.uid() and j.status in ('completed', 'pending_review')),
  done as (select * from mine where status = 'completed')
  select jsonb_build_object(
    'total', (select coalesce(sum(crew_payout + tip_amount), 0) from done),
    'clean', (select coalesce(sum(greatest(0, crew_payout - travel_fee_cleaner)), 0) from done),
    'travel', (select coalesce(sum(travel_fee_cleaner), 0) from done),
    'tips', (select coalesce(sum(tip_amount), 0) from done),
    'week', (select coalesce(sum(crew_payout + tip_amount), 0) from done where earned_at >= v_week),
    'pending', (select coalesce(sum(crew_payout), 0) from mine where status = 'pending_review'),
    'completed_count', (select count(*) from done),
    'pending_count', (select count(*) from mine where status = 'pending_review'),
    'days', (select jsonb_agg(jsonb_build_object('day', d.day,
                      'total', (select coalesce(sum(crew_payout + tip_amount), 0) from done
                                where (earned_at at time zone 'America/Detroit')::date = d.day)) order by d.day)
             from (select (v_today - g)::date as day from generate_series(0, 6) g) d))
    into v_out;
  return v_out;
end $$;

-- A customer's own cleans with their rooms. 'current' = not finished (capped at 200);
-- 'past' = completed and cancelled, newest window first, paged.
create function public.customer_jobs_page(
  p_group text default 'current', p_before timestamptz default null, p_before_id uuid default null, p_limit integer default 20
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
  v_before timestamptz := coalesce(p_before, 'infinity');
  v_before_id uuid := coalesce(p_before_id, case when p_before is null then 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
                                                 else '00000000-0000-0000-0000-000000000000'::uuid end);
  v_rows jsonb; v_n integer; v_last jsonb;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if p_group is null or p_group not in ('current', 'past') then raise exception 'Unknown list'; end if;
  if p_group = 'current' then
    v_limit := 200;
    select coalesce(jsonb_agg(x.row order by x.scheduled_window, x.id), '[]'::jsonb), count(*) into v_rows, v_n
    from (
      select j.scheduled_window, j.id,
             private.job_json(j) || jsonb_build_object('sort_at', j.scheduled_window,
               'job_rooms', (select coalesce(jsonb_agg(to_jsonb(r) order by r.sort_order, r.id), '[]'::jsonb)
                             from job_rooms r where r.job_id = j.id)) as row
      from jobs j
      where j.customer_id = auth.uid() and j.status not in ('completed', 'cancelled')
      order by j.scheduled_window, j.id
      limit v_limit + 1) x;
    if v_n > v_limit then v_rows := v_rows - v_limit; end if;
    return jsonb_build_object('rows', v_rows, 'has_more', v_n > v_limit, 'next_before', null, 'next_before_id', null);
  end if;
  select coalesce(jsonb_agg(x.row order by x.scheduled_window desc, x.id desc), '[]'::jsonb), count(*) into v_rows, v_n
  from (
    select j.scheduled_window, j.id,
           private.job_json(j) || jsonb_build_object('sort_at', j.scheduled_window,
             'job_rooms', (select coalesce(jsonb_agg(to_jsonb(r) order by r.sort_order, r.id), '[]'::jsonb)
                           from job_rooms r where r.job_id = j.id)) as row
    from jobs j
    where j.customer_id = auth.uid() and j.status in ('completed', 'cancelled')
      and (j.scheduled_window, j.id) < (v_before, v_before_id)
    order by j.scheduled_window desc, j.id desc
    limit v_limit + 1) x;
  if v_n > v_limit then v_rows := v_rows - v_limit; end if;
  v_last := v_rows -> -1;
  return jsonb_build_object('rows', v_rows, 'has_more', v_n > v_limit,
    'next_before', case when v_n > v_limit then v_last -> 'sort_at' end,
    'next_before_id', case when v_n > v_limit then v_last -> 'id' end);
end $$;

-- ---------------------------------------------------------------------------
-- 6. Demo only: simulated people to view the demo as
-- ---------------------------------------------------------------------------
-- The accounts supabase/sim creates (sim+NNN@clearsweep.demo) that are worth a look, for the
-- demo's "view as" picker. Refuses on a live database and for anyone who is not signed in to a
-- demo account; empty when the simulator is not installed. It reveals nothing a visitor of the
-- public demo could not already see as the demo owner. signin_ready tells the picker whether
-- the account has the demo password (sim.enable_signin()).
create function public.demo_cast() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c_password constant text := 'clearsweep-demo';
  v_chosen uuid[] := '{}'; v_out jsonb := '[]'::jsonb; r record; t record; v_ready boolean;
  v_today date := (now() at time zone 'America/Detroit')::date;
begin
  if auth.uid() is null
     or not exists (select 1 from auth.users where id = auth.uid() and email like '%@clearsweep.demo') then
    raise exception 'Demo accounts only';
  end if;
  if coalesce((select live from app_settings where id = 1), true) then
    raise exception 'Not available on a live site';
  end if;
  if to_regclass('sim.people') is null then return '[]'::jsonb; end if;

  for t in select * from (values
      (1, 'busiest_cleaner', 'crew', 3), (2, 'cleaner_today', 'crew', 1), (3, 'new_cleaner', 'crew', 1),
      (4, 'touch_up', 'customer', 1), (5, 'review_waiting', 'customer', 1), (6, 'scope_change', 'customer', 1),
      (7, 'plan_member', 'customer', 2), (8, 'upcoming', 'customer', 1), (9, 'cancelled', 'customer', 1),
      (10, 'regular', 'customer', 1)) as v(ord, tag, role, take) order by ord
  loop
    for r in
      select p.id, u.email, p.full_name, p.subscription_plan, p.subscription_status, s.*
      from profiles p
      join auth.users u on u.id = p.id
      cross join lateral (
        select count(*) filter (where j.status = 'completed') as done,
               count(*) filter (where j.status <> 'cancelled') as cleans,
               count(*) filter (where j.status in ('open', 'accepted') and j.scheduled_window > now()) as upcoming,
               count(*) filter (where j.status = 'cancelled') as cancelled,
               count(*) filter (where j.status = 'touch_up') as touch_ups,
               count(*) filter (where j.status = 'pending_review') as reviews,
               count(*) filter (where j.status = 'scope_adjustment_pending') as scopes,
               count(*) filter (where j.status in ('in_progress', 'scope_adjustment_pending', 'touch_up')
                                   or (j.status = 'accepted' and (j.scheduled_window at time zone 'America/Detroit')::date = v_today)) as today
        from jobs j
        where (t.role = 'crew' and j.crew_id = p.id) or (t.role = 'customer' and j.customer_id = p.id)) s
      where u.email ~ '^sim\+[0-9]+@clearsweep\.demo$'
        and p.role = t.role and not (p.id = any (v_chosen))
        and (t.role <> 'crew' or p.crew_active)
        and case t.tag
              when 'busiest_cleaner' then s.done > 0
              when 'cleaner_today' then s.today > 0
              when 'new_cleaner' then true
              when 'touch_up' then s.touch_ups > 0
              when 'review_waiting' then s.reviews > 0
              when 'scope_change' then s.scopes > 0
              when 'plan_member' then p.subscription_status = 'active' and p.subscription_plan is not null
              when 'upcoming' then s.upcoming > 0
              when 'cancelled' then s.cancelled > 0
              else s.cleans > 0 and p.subscription_plan is null
            end
      order by case when t.tag = 'new_cleaner' then s.done when t.role = 'crew' then -s.done else -s.cleans end, p.id
      limit t.take
    loop
      exit when jsonb_array_length(v_out) >= 12;
      v_chosen := v_chosen || r.id;
      -- (checked for the chosen few only: comparing a password hash is slow by design)
      select u.encrypted_password = extensions.crypt(c_password, u.encrypted_password)
             and (u.banned_until is null or u.banned_until < now())
        into v_ready from auth.users u where u.id = r.id;
      v_out := v_out || jsonb_build_object(
        'id', r.id, 'email', r.email, 'name', r.full_name, 'role', t.role, 'tag', t.tag, 'signin_ready', coalesce(v_ready, false),
        'description',
          case when t.role = 'crew' then
            format('Cleaner · %s clean%s done · %s on the calendar', r.done, case when r.done = 1 then '' else 's' end, r.upcoming)
            || case when r.today > 0 then ' · working today' else '' end
            || coalesce((select ' · ' || round(avg(rating), 1) || '★' from job_reviews where crew_id = r.id having count(*) > 0), '')
          else
            case when r.subscription_status = 'active' and r.subscription_plan is not null
                 then initcap(r.subscription_plan) || ' plan member' else 'Customer' end
            || format(' · %s clean%s', r.cleans, case when r.cleans = 1 then '' else 's' end)
            || case t.tag
                 when 'touch_up' then ' · a touch-up in progress'
                 when 'review_waiting' then ' · a walk-through waiting'
                 when 'scope_change' then ' · a price change to answer'
                 when 'cancelled' then format(' · %s cancelled', r.cancelled)
                 else case when r.upcoming > 0 then format(' · %s coming up', r.upcoming) else '' end
               end
          end);
    end loop;
  end loop;
  return v_out;
end $$;

-- A simulated account may carry the public demo password (sim.enable_signin()). Going live
-- therefore locks every demo address that is still there, not only the seven seats it deletes.
-- Unchanged from 20261203000020 otherwise.
create or replace function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare v_was_live boolean;
begin
  perform pg_advisory_xact_lock(784121); -- the lock go_live_base() takes
  select live into v_was_live from app_settings where id = 1;
  perform public.go_live_payments(p_owner_email);
  if v_was_live is not true then
    delete from crew_vetting where true;
    update app_settings set require_crew_vetting = false where id = 1 and require_crew_vetting;
    update rate_card set max_days_ahead = 90 where id = 1 and max_days_ahead <> 90;
  end if;
  perform public.lock_demo_accounts();
end $$;

-- ---------------------------------------------------------------------------
-- 7. Grants
-- ---------------------------------------------------------------------------
-- create or replace keeps the grants of accept_job, assign_job, reschedule_job, report_no_show,
-- submit_job, respond_scope_adjustment (authenticated) and go_live (service role only).
revoke all on function public.crew_busy(uuid) from public, anon;
revoke all on function public.owner_jobs_page(text, text, date, date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.owner_jobs_counts(text, date, date) from public, anon;
revoke all on function public.crew_jobs_page(text, timestamptz, uuid, integer) from public, anon;
revoke all on function public.crew_earnings_summary() from public, anon;
revoke all on function public.customer_jobs_page(text, timestamptz, uuid, integer) from public, anon;
revoke all on function public.demo_cast() from public, anon;
grant execute on function public.crew_busy(uuid) to authenticated;
grant execute on function public.owner_jobs_page(text, text, date, date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.owner_jobs_counts(text, date, date) to authenticated;
grant execute on function public.crew_jobs_page(text, timestamptz, uuid, integer) to authenticated;
grant execute on function public.crew_earnings_summary() to authenticated;
grant execute on function public.customer_jobs_page(text, timestamptz, uuid, integer) to authenticated;
grant execute on function public.demo_cast() to authenticated;
