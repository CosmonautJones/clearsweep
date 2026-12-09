-- 1.9.1: the owner overview stops adding up every clean ever made each time it loads (audit fix 7).
--
-- Before: owner_overview() ran a dozen sums and counts over the whole jobs table, and a sum over the
-- whole payments table, on every load (and the overview reloads whenever a job changes). That gets
-- slower with every clean the business does.
--
-- Now: running totals are kept as jobs and payments change, one row per job status and one row per
-- payments mode, so the all-time figures (revenue, payouts, travel fees, deposits held, pipeline,
-- the status counts, average distance, collected) are read from a handful of rows. The figures are
-- exactly the same as before. The lists on the overview were already limited to recent or open items;
-- they get indexes so they don't read old rows either.
--
--   1. Totals tables (private) and a rebuild that fills them from scratch.
--   2. Triggers on jobs and payments that keep them current.
--   3. owner_overview_base() and owner_overview() read the totals.
--   4. Indexes for the recent / open lists.
--   5. private.overview_totals_drift(): compares the totals with a full recount (for tests and checks).
--
-- Deploy order: either order works. The app reads the same keys as before.

-- ---------------------------------------------------------------------------
-- 1. Totals
-- ---------------------------------------------------------------------------
create table if not exists private.overview_job_totals (
  status text primary key,
  jobs bigint not null default 0,
  price numeric not null default 0,          -- sum(estimated_price)
  payout numeric not null default 0,         -- sum(crew_payout)
  travel numeric not null default 0,         -- sum(travel_fee)
  deposits numeric not null default 0,       -- sum(deposit_amount)
  distance_sum numeric not null default 0,   -- sum(distance_miles) where known
  distance_n bigint not null default 0,      -- jobs with a known distance
  travel_n bigint not null default 0,        -- jobs with travel_fee > 0
  baseline_n bigint not null default 0       -- baseline deep cleans
);

-- "Collected" money, by the payments mode of the payment's clean. Only rows that count toward
-- collected are added: succeeded deposits, balances, adjustments, refunds and cancellation fees,
-- and refunds that went out.
create table if not exists private.overview_payment_totals (
  payments_mode text primary key,
  collected numeric not null default 0
);

alter table private.overview_job_totals enable row level security;
alter table private.overview_payment_totals enable row level security;
revoke all on private.overview_job_totals, private.overview_payment_totals from public, anon, authenticated;

create or replace function private.overview_payment_counts(p_status text, p_kind text) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select (p_status = 'succeeded' and p_kind in ('deposit', 'balance', 'adjustment', 'refund', 'cancel_fee'))
      or (p_status = 'refunded' and p_kind = 'refund');
$$;

-- Fills both tables from scratch. Holds off job and payment writes while it runs (a moment).
create or replace function private.overview_totals_rebuild() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  lock table public.jobs, public.payments in share mode;
  delete from private.overview_job_totals where true;
  insert into private.overview_job_totals (status, jobs, price, payout, travel, deposits, distance_sum, distance_n, travel_n, baseline_n)
  select status, count(*), coalesce(sum(estimated_price), 0), coalesce(sum(crew_payout), 0), coalesce(sum(travel_fee), 0),
         coalesce(sum(deposit_amount), 0), coalesce(sum(distance_miles), 0), count(distance_miles),
         count(*) filter (where travel_fee > 0), count(*) filter (where booking_type = 'baseline_deep')
  from public.jobs group by status;
  delete from private.overview_payment_totals where true;
  insert into private.overview_payment_totals (payments_mode, collected)
  select j.payments_mode, sum(p.amount)
  from public.payments p join public.jobs j on j.id = p.job_id
  where private.overview_payment_counts(p.status, p.kind)
  group by j.payments_mode;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Keeping them current
-- ---------------------------------------------------------------------------
-- Every tracking trigger first takes one transaction-level lock (private.overview_totals_lock()), so
-- totals are changed by one transaction at a time, each reading what the previous one committed.
-- That closes two gaps a reviewer found: a payment counted against a clean that another transaction
-- was deleting at the same moment, and a payment counted under a payments mode that another
-- transaction was switching. Writes that change the totals wait for each other until commit; at this
-- business's size that is a few milliseconds. Postgres can still end one of two transactions that
-- wait on each other in other ways (a deadlock); it then rolls that one back whole, so the totals
-- stay right. Within a call, rows are written in status / mode order.
create or replace function private.overview_totals_lock() returns void
language sql volatile set search_path = pg_catalog as $$
  select pg_advisory_xact_lock(7310191);  -- any fixed number; only these triggers use it
$$;

create or replace function private.overview_jobs_track() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform private.overview_totals_lock();
  insert into private.overview_job_totals as t
    (status, jobs, price, payout, travel, deposits, distance_sum, distance_n, travel_n, baseline_n)
  select d.status, sum(d.jobs), sum(d.price), sum(d.payout), sum(d.travel), sum(d.deposits),
         sum(d.distance_sum), sum(d.distance_n), sum(d.travel_n), sum(d.baseline_n)
  from (
    select old.status, -1 as jobs, -old.estimated_price as price, -old.crew_payout as payout, -old.travel_fee as travel,
           -old.deposit_amount as deposits, -coalesce(old.distance_miles, 0) as distance_sum,
           -(old.distance_miles is not null)::int as distance_n, -(old.travel_fee > 0)::int as travel_n,
           -(old.booking_type = 'baseline_deep')::int as baseline_n
    where tg_op in ('UPDATE', 'DELETE')
    union all
    select new.status, 1, new.estimated_price, new.crew_payout, new.travel_fee, new.deposit_amount,
           coalesce(new.distance_miles, 0), (new.distance_miles is not null)::int, (new.travel_fee > 0)::int,
           (new.booking_type = 'baseline_deep')::int
    where tg_op in ('INSERT', 'UPDATE')
  ) d
  group by d.status
  order by d.status
  on conflict (status) do update set
    jobs = t.jobs + excluded.jobs, price = t.price + excluded.price, payout = t.payout + excluded.payout,
    travel = t.travel + excluded.travel, deposits = t.deposits + excluded.deposits,
    distance_sum = t.distance_sum + excluded.distance_sum, distance_n = t.distance_n + excluded.distance_n,
    travel_n = t.travel_n + excluded.travel_n, baseline_n = t.baseline_n + excluded.baseline_n;
  return null;
end $$;

drop trigger if exists overview_jobs_track on public.jobs;
create trigger overview_jobs_track after insert or delete on public.jobs
  for each row execute function private.overview_jobs_track();
drop trigger if exists overview_jobs_track_update on public.jobs;
create trigger overview_jobs_track_update after update on public.jobs
  for each row when ((old.status, old.estimated_price, old.crew_payout, old.travel_fee, old.deposit_amount,
                      old.distance_miles, old.booking_type)
                     is distinct from
                     (new.status, new.estimated_price, new.crew_payout, new.travel_fee, new.deposit_amount,
                      new.distance_miles, new.booking_type))
  execute function private.overview_jobs_track();

-- Adds p_delta to the collected total of p_mode (null mode: nothing).
create or replace function private.overview_collected_add(p_mode_a text, p_delta_a numeric, p_mode_b text, p_delta_b numeric)
returns void language sql security definer set search_path = public, pg_temp as $$
  insert into private.overview_payment_totals as t (payments_mode, collected)
  select m, sum(d) from (values (p_mode_a, p_delta_a), (p_mode_b, p_delta_b)) v(m, d)
  where m is not null and d is not null and d <> 0
  group by m order by m
  on conflict (payments_mode) do update set collected = t.collected + excluded.collected;
$$;

create or replace function private.overview_payments_track() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_old_mode text; v_new_mode text; v_old numeric := 0; v_new numeric := 0;
begin
  perform private.overview_totals_lock();
  -- A payment whose clean is gone counted for nothing (its clean's delete already took it out).
  if tg_op in ('UPDATE', 'DELETE') and old.job_id is not null and private.overview_payment_counts(old.status, old.kind) then
    select payments_mode into v_old_mode from public.jobs where id = old.job_id;
    if found then v_old := -old.amount; end if;
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.job_id is not null and private.overview_payment_counts(new.status, new.kind) then
    select payments_mode into v_new_mode from public.jobs where id = new.job_id;
    if found then v_new := new.amount; end if;
  end if;
  perform private.overview_collected_add(v_old_mode, v_old, v_new_mode, v_new);
  return null;
end $$;

drop trigger if exists overview_payments_track on public.payments;
create trigger overview_payments_track after insert or delete on public.payments
  for each row execute function private.overview_payments_track();
drop trigger if exists overview_payments_track_update on public.payments;
create trigger overview_payments_track_update after update on public.payments
  for each row when ((old.status, old.kind, old.amount, old.job_id) is distinct from (new.status, new.kind, new.amount, new.job_id))
  execute function private.overview_payments_track();

-- A clean switching payments mode takes its collected money with it.
create or replace function private.overview_jobs_mode_track() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v numeric;
begin
  perform private.overview_totals_lock();
  select sum(amount) into v from public.payments
  where job_id = new.id and private.overview_payment_counts(status, kind);
  perform private.overview_collected_add(old.payments_mode, -v, new.payments_mode, v);
  return null;
end $$;

drop trigger if exists overview_jobs_mode_track on public.jobs;
create trigger overview_jobs_mode_track after update on public.jobs
  for each row when (old.payments_mode is distinct from new.payments_mode)
  execute function private.overview_jobs_mode_track();

-- A deleted clean's payments are deleted with it (on delete cascade), and by then their clean is gone,
-- so the payments trigger can't find its mode. So they are taken out here, just before the delete,
-- while they still point at the clean. Named to run after the other before-delete triggers, so it
-- only runs when the delete goes ahead.
create or replace function private.overview_jobs_delete_payments() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v numeric;
begin
  perform private.overview_totals_lock();
  select sum(amount) into v from public.payments
  where job_id = old.id and private.overview_payment_counts(status, kind);
  perform private.overview_collected_add(old.payments_mode, -v, null, null);
  return old;
end $$;

drop trigger if exists zz_overview_jobs_delete_payments on public.jobs;
create trigger zz_overview_jobs_delete_payments before delete on public.jobs
  for each row execute function private.overview_jobs_delete_payments();

-- Emptying a table empties its totals.
create or replace function private.overview_truncate_track() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'jobs' then
    delete from private.overview_job_totals where true;
  end if;
  delete from private.overview_payment_totals where true; -- either table emptied: nothing joins
  return null;
end $$;

drop trigger if exists overview_jobs_truncate on public.jobs;
create trigger overview_jobs_truncate after truncate on public.jobs
  for each statement execute function private.overview_truncate_track();
drop trigger if exists overview_payments_truncate on public.payments;
create trigger overview_payments_truncate after truncate on public.payments
  for each statement execute function private.overview_truncate_track();

-- Fill them now. From here on the triggers keep them current.
select private.overview_totals_rebuild();

-- ---------------------------------------------------------------------------
-- 3. The overview reads the totals
-- ---------------------------------------------------------------------------
create or replace function public.owner_overview_base() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare res jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select jsonb_build_object(
    'by_status', coalesce(jsonb_object_agg(t.status, t.jobs) filter (where t.jobs <> 0), '{}'),
    'revenue_completed', coalesce(sum(t.price) filter (where t.status = 'completed'), 0),
    'cleaner_payouts', coalesce(sum(t.payout) filter (where t.status = 'completed'), 0),
    'travel_fees', coalesce(sum(t.travel) filter (where t.status <> 'cancelled'), 0),
    'deposits_held', coalesce(sum(t.deposits) filter (where t.status in ('open','accepted','in_progress','scope_adjustment_pending','pending_review','touch_up')), 0),
    'pipeline_value', coalesce(sum(t.price) filter (where t.status not in ('completed','cancelled')), 0),
    'subscribers', (select count(*) from profiles where subscription_status = 'active'),
    'new_clients_pending_baseline', coalesce(sum(t.baseline_n) filter (where t.status not in ('completed','cancelled')), 0),
    'avg_distance_miles', round(sum(t.distance_sum) / nullif(sum(t.distance_n), 0), 1),
    'outside_free_radius', coalesce(sum(t.travel_n), 0),
    -- Open cleans, and completed ones from the last 12 months (1.8.0). Two index-backed parts.
    'demand', (select coalesce(jsonb_agg(jsonb_build_object('lat', lat, 'lng', lng, 'value', estimated_price, 'status', status, 'distance', distance_miles)), '[]')
               from (select lat, lng, estimated_price, status, distance_miles from jobs
                     where status in ('open','accepted','in_progress','scope_adjustment_pending','pending_review','touch_up') and lat is not null
                     union all
                     select lat, lng, estimated_price, status, distance_miles from jobs
                     where status = 'completed' and lat is not null
                       and coalesce(completed_at, scheduled_window, created_at) > now() - interval '365 days') d)
  ) into res
  from private.overview_job_totals t;
  return res;
end $$;
revoke all on function public.owner_overview_base() from public, anon, authenticated;

-- Same keys and figures as 20261208000024's owner_overview(), in one function (it used to stack three,
-- two of which worked out "collected" from every payment ever made).
create or replace function public.owner_overview() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_live boolean := coalesce((select live from app_settings where id = 1), false);
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return public.owner_overview_base() || jsonb_build_object(
    'payments_mode', private.payments_mode(),
    -- In a live database only card-mode cleans are real money; the demo counts its simulated rows.
    'collected', (select coalesce(sum(collected), 0) from private.overview_payment_totals
                  where payments_mode = 'stripe' or not v_live),
    'uncollected_forfeits', (select coalesce(jsonb_agg(jsonb_build_object(
                               'job_id', p.job_id, 'customer_id', p.customer_id, 'amount', p.amount,
                               'cancelled_at', j.cancelled_at, 'cancel_reason', j.cancel_reason)
                               order by p.created_at, p.id), '[]'::jsonb)
                             from payments p join jobs j on j.id = p.job_id
                             where p.kind = 'forfeit' and p.status = 'cancelled' and j.payments_mode = 'stripe'
                               and p.created_at > now() - interval '60 days'),
    'unpaid_balances', (select coalesce(sum(t.amount), 0) from payment_tasks t join jobs j on j.id = t.job_id
                        where t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed')
                          and j.status <> 'cancelled'),
    'unpaid_detached', (select coalesce(jsonb_agg(jsonb_build_object(
                          'task_id', t.id, 'kind', t.kind, 'amount', t.amount, 'status', t.status,
                          'can_write_off', t.status = 'failed', 'outcome_unknown', t.outcome_unknown, 'last_error', t.last_error, 'created_at', t.created_at)
                          order by t.created_at, t.id), '[]'::jsonb)
                        from payment_tasks t
                        where t.job_id is null and t.kind in ('balance', 'deposit_visit', 'tip', 'cancel_fee')
                          and t.status in ('processing', 'failed')),
    'unpaid', (select coalesce(jsonb_agg(jsonb_build_object(
                        'job_id', t.job_id, 'customer_id', t.customer_id, 'kind', t.kind, 'amount', t.amount,
                        'status', case when t.outcome_unknown then 'checking'
                                       when t.status = 'failed' or t.schedule_step > 0 then 'failed' else 'due' end,
                        'attempts', t.attempts, 'outcome_unknown', t.outcome_unknown,
                        'next_attempt_at', case when t.status = 'queued' then t.next_attempt_at end,
                        'last_error', t.last_error) order by t.created_at, t.id), '[]'::jsonb)
               from payment_tasks t join jobs j on j.id = t.job_id
               where ((t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed') and j.status <> 'cancelled')
                      or (t.kind = 'tip' and t.status = 'failed' and t.outcome_unknown))),
    'cancel_fees', (select coalesce(jsonb_agg(jsonb_build_object(
                      'job_id', p.job_id, 'customer_id', p.customer_id, 'amount', p.amount,
                      'status', case when t.outcome_unknown then 'checking'
                                     when p.method_label = 'Not collected' and p.status = 'cancelled' then 'not_collected'
                                     when p.status = 'pending' then 'due' else p.status end,
                      'last_error', coalesce(t.last_error, p.failure_message),
                      'cancelled_at', j.cancelled_at, 'cancel_reason', j.cancel_reason)
                      order by p.created_at desc, p.id), '[]'::jsonb)
                    from payments p join jobs j on j.id = p.job_id
                    left join payment_tasks t on t.payment_id = p.id
                    where p.kind = 'cancel_fee' and p.created_at > now() - interval '60 days'
                      and (p.status in ('pending', 'failed') or (p.status = 'cancelled' and p.method_label = 'Not collected'))),
    'tips_30d', (select coalesce(sum(p.amount), 0) from payments p join jobs j on j.id = p.job_id
                 where p.kind = 'tip' and p.status = 'succeeded' and p.created_at > now() - interval '30 days'
                   and (j.payments_mode = 'stripe' or not v_live)),
    'ratings', jsonb_build_object(
      'average', (select round(avg(rating), 2) from job_reviews where created_at > now() - interval '90 days'),
      'count', (select count(*) from job_reviews where created_at > now() - interval '90 days'),
      'low', (select coalesce(jsonb_agg(jsonb_build_object(
                'job_id', r.job_id, 'customer_id', r.customer_id, 'crew_id', r.crew_id, 'rating', r.rating,
                'comment', r.comment, 'created_at', r.created_at) order by r.created_at desc), '[]'::jsonb)
              from job_reviews r where r.rating <= 3 and r.created_at > now() - interval '30 days'))
  );
end $$;
revoke all on function public.owner_overview() from public, anon;
grant execute on function public.owner_overview() to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Indexes for the recent and open lists
-- ---------------------------------------------------------------------------
create index if not exists payments_kind_created_idx on public.payments (kind, created_at);
create index if not exists job_reviews_created_idx on public.job_reviews (created_at);
create index if not exists payment_tasks_open_idx on public.payment_tasks (created_at, id)
  where status in ('queued', 'processing', 'failed');
create index if not exists jobs_completed_recent_idx on public.jobs ((coalesce(completed_at, scheduled_window, created_at)))
  where status = 'completed';
create index if not exists profiles_active_subscribers_idx on public.profiles (id) where subscription_status = 'active';

-- ---------------------------------------------------------------------------
-- 5. Drift check
-- ---------------------------------------------------------------------------
-- Recounts everything the slow way and returns what differs from the running totals: '{}' means
-- they agree. SQL editor and tests only.
create or replace function private.overview_totals_drift() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with fresh as (
    select status, count(*) jobs, coalesce(sum(estimated_price), 0) price, coalesce(sum(crew_payout), 0) payout,
           coalesce(sum(travel_fee), 0) travel, coalesce(sum(deposit_amount), 0) deposits,
           coalesce(sum(distance_miles), 0) distance_sum, count(distance_miles) distance_n,
           count(*) filter (where travel_fee > 0) travel_n, count(*) filter (where booking_type = 'baseline_deep') baseline_n
    from jobs group by status
  ), kept as (
    select * from private.overview_job_totals where jobs <> 0 or price <> 0 or payout <> 0 or travel <> 0 or deposits <> 0
      or distance_sum <> 0 or distance_n <> 0 or travel_n <> 0 or baseline_n <> 0
  ), job_diff as (
    select coalesce(f.status, k.status) status, to_jsonb(f) - 'status' fresh, to_jsonb(k) - 'status' kept
    from fresh f full join kept k using (status)
    where (f.jobs, f.price, f.payout, f.travel, f.deposits, f.distance_sum, f.distance_n, f.travel_n, f.baseline_n)
          is distinct from (k.jobs, k.price, k.payout, k.travel, k.deposits, k.distance_sum, k.distance_n, k.travel_n, k.baseline_n)
  ), pay_fresh as (
    select j.payments_mode, sum(p.amount) collected
    from payments p join jobs j on j.id = p.job_id
    where private.overview_payment_counts(p.status, p.kind)
    group by j.payments_mode
  ), pay_diff as (
    select coalesce(f.payments_mode, k.payments_mode) payments_mode, f.collected fresh, k.collected kept
    from pay_fresh f full join (select * from private.overview_payment_totals where collected <> 0) k using (payments_mode)
    where f.collected is distinct from k.collected
  )
  select coalesce((select jsonb_object_agg(status, jsonb_build_object('fresh', fresh, 'kept', kept)) from job_diff), '{}')
      || coalesce((select jsonb_object_agg('collected:' || payments_mode, jsonb_build_object('fresh', fresh, 'kept', kept)) from pay_diff), '{}');
$$;

revoke all on all functions in schema private from public, anon, authenticated;
