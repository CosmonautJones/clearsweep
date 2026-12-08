-- ClearSweep v1.0.0 (Part 2) — Complete Roles (Owner, Crew, Customer) & Ops Hardening
--
-- Adds database support for:
--   1. Crash-safe notification claiming (notifications.claimed_at + notify_claim_batch / notify_finish)
--   2. Audit log table (public.audit_logs, owner-read only)
--   3. Customer completeness:
--      - Default saved entry_notes & layout_notes (profiles + save_customer_home_defaults)
--      - Reuse customer's own completed baseline room photos on repeat cleans (own_photo_ref upgrade)
--      - Full subscription lifecycle: join / switch / cancel plan (manage_subscription), skip_next_visit
--      - Centralized billing & receipts history (customer_billing_history)
--      - Post-completion issue reporting (customer_report_issue)
--   4. Crew completeness:
--      - Editable base address, persisted radar radius, and weekly availability (save_crew_profile)
--      - Withdraw pending scope adjustment (withdraw_scope_adjustment)
--      - Report customer lockout / no-show on-site (crew_report_lockout)
--      - Period-filtered earnings + payroll status (crew_earnings_period)
--   5. Owner completeness:
--      - Customers CRM directory & detail (owner_list_customers, owner_customer_detail, owner_adjust_credits)
--      - Crew payroll ledger (public.crew_payouts + owner_crew_payroll + owner_record_payout)
--      - Upgraded Job Detail RPC (owner_job_detail: customer contact, entry notes, scope adjustments, review)
--      - Manual / partial refunds (owner_issue_refund)
--      - Safe hub deletion (owner_delete_hub) + guard against deactivating the last active hub
--      - Actionable Overview alerts & period KPIs (owner_overview_insights)
--   6. Scheduled retention cleanup (private.cleanup_old_data via pg_cron)

-- ===========================================================================
-- 1. Crash-Safe Notification Claiming
-- ===========================================================================
alter table public.notifications
  add column if not exists claimed_at timestamptz;

-- Claims up to p_limit undelivered notifications that are not currently claimed (or whose claim
-- expired >5 minutes ago due to a serverless crash/timeout). Does NOT set delivered_at upfront.
create or replace function public.notify_claim_batch(p_limit integer default 50)
returns setof public.notifications
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
begin
  return query
  with picked as (
    select n.id
    from notifications n
    where n.delivered_at is null
      and n.created_at > now() - interval '24 hours'
      and (n.claimed_at is null or n.claimed_at < now() - interval '5 minutes')
      and (n.channels && array['push', 'email', 'sms'])
    order by n.created_at, n.id
    limit v_limit
    for update skip locked
  )
  update notifications n
  set claimed_at = now()
  from picked
  where n.id = picked.id
  returning n.*;
end $$;
revoke all on function public.notify_claim_batch(integer) from public, anon, authenticated;
grant execute on function public.notify_claim_batch(integer) to service_role;

create or replace function public.notify_finish(
  p_id uuid, p_delivered boolean, p_error text default null
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_delivered is true then
    update notifications set
      delivered_at = now(),
      claimed_at = null,
      delivery_error = nullif(left(coalesce(p_error, ''), 300), '')
    where id = p_id;
  else
    update notifications set
      claimed_at = null,
      delivery_error = nullif(left(coalesce(p_error, ''), 300), '')
    where id = p_id;
  end if;
end $$;
revoke all on function public.notify_finish(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.notify_finish(uuid, boolean, text) to service_role;

-- ===========================================================================
-- 2. Audit Log Table (Owner-Read Only)
-- ===========================================================================
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references public.profiles(id) on delete set null,
  action text not null check (char_length(action) between 1 and 80),
  target_type text not null check (char_length(target_type) between 1 and 40),
  target_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_created_idx on public.audit_logs (created_at desc);
create index if not exists audit_logs_actor_idx on public.audit_logs (actor_id) where actor_id is not null;
alter table public.audit_logs enable row level security;
revoke all on public.audit_logs from public, anon, authenticated;
grant select on public.audit_logs to authenticated;

drop policy if exists audit_logs_owner_read on public.audit_logs;
create policy audit_logs_owner_read on public.audit_logs for select to authenticated
  using ((select public.is_owner()));

create or replace function private.log_audit(
  p_action text, p_target_type text, p_target_id uuid default null, p_details jsonb default '{}'::jsonb
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into audit_logs (actor_id, action, target_type, target_id, details)
  values (auth.uid(), left(p_action, 80), left(p_target_type, 40), p_target_id, coalesce(p_details, '{}'::jsonb));
exception when others then
  raise warning 'clearsweep: audit log skipped (%)', sqlerrm;
end $$;
revoke all on function private.log_audit(text, text, uuid, jsonb) from public, anon, authenticated;

-- ===========================================================================
-- 3. Profile Extensions (Saved Home Defaults & Crew Availability)
-- ===========================================================================
alter table public.profiles
  add column if not exists default_entry_notes text check (default_entry_notes is null or char_length(default_entry_notes) <= 1000),
  add column if not exists default_layout_notes text check (default_layout_notes is null or char_length(default_layout_notes) <= 2000),
  add column if not exists crew_availability jsonb;

-- Allow customers to reuse photos already on their own completed baseline job when booking repeat cleans.
create or replace function public.own_photo_ref(p_url text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select p_url is null
      or left(p_url, 5) <> 'sb://'
      or (auth.uid() is not null
          and position('..' in p_url) = 0
          and (
            starts_with(p_url, 'sb://job-photos/' || auth.uid()::text || '/')
            or exists (
              select 1 from profiles p
              join job_rooms r on r.job_id = p.baseline_job_id
              where p.id = auth.uid()
                and p.baseline_job_id is not null
                and (r.crew_after_photo_url = p_url or r.customer_photo_url = p_url)
            )
          ));
$$;

-- Customer saves default entry & layout notes (and optional home specs) for future bookings.
create or replace function public.save_customer_home_defaults(
  p_entry_notes text default null,
  p_layout_notes text default null,
  p_sqft integer default null,
  p_bedrooms integer default null,
  p_bathrooms numeric default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_entry text := nullif(left(btrim(coalesce(p_entry_notes, '')), 1000), '');
  v_layout text := nullif(left(btrim(coalesce(p_layout_notes, '')), 2000), '');
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  update profiles set
    default_entry_notes = v_entry,
    default_layout_notes = v_layout,
    home_sqft = case when p_sqft is not null then least(25000, greatest(300, p_sqft)) else home_sqft end,
    home_bedrooms = case when p_bedrooms is not null then least(25, greatest(0, p_bedrooms)) else home_bedrooms end,
    home_bathrooms = case when p_bathrooms is not null then least(25, greatest(0, p_bathrooms)) else home_bathrooms end
  where id = auth.uid();
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.save_customer_home_defaults(text, text, integer, integer, numeric) from public, anon;
grant execute on function public.save_customer_home_defaults(text, text, integer, integer, numeric) to authenticated;

-- Full customer subscription lifecycle: join / switch / cancel after baseline is complete.
create or replace function public.manage_subscription(p_action text, p_plan text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me profiles%rowtype; pl subscription_plans%rowtype;
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null or me.role <> 'customer' then raise exception 'Customers only'; end if;
  if p_action not in ('join', 'switch', 'cancel') then raise exception 'Unknown action'; end if;

  if p_action = 'cancel' then
    if me.subscription_status <> 'active' then raise exception 'No active plan to cancel'; end if;
    update profiles set subscription_status = 'none', subscription_plan = null, recurring_paused = true
    where id = me.id;
    return jsonb_build_object('status', 'none', 'plan', null, 'credits_kept', me.clean_credits);
  end if;

  if me.baseline_job_id is null then
    raise exception 'Complete your baseline Deep Clean before joining a plan';
  end if;
  select * into pl from subscription_plans where id = p_plan;
  if pl.id is null then raise exception 'Choose Essential, Plus, or Premium'; end if;

  update profiles set
    subscription_status = 'active',
    subscription_plan = pl.id,
    recurring_paused = case when p_action = 'join' then false else recurring_paused end
  where id = me.id;
  return jsonb_build_object('status', 'active', 'plan', pl.id, 'label', pl.label);
end $$;
revoke all on function public.manage_subscription(text, text) from public, anon;
grant execute on function public.manage_subscription(text, text) to authenticated;

-- Skip the next auto-scheduled maintenance visit cleanly (only if within free cancellation window).
create or replace function public.skip_next_visit() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; free_hours numeric; hrs numeric;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into v_job from jobs
  where customer_id = auth.uid()
    and booking_type = 'subscription_maintenance'
    and status in ('open', 'accepted')
    and scheduled_window > now()
  order by scheduled_window, id
  limit 1
  for update;
  if v_job.id is null then raise exception 'No upcoming regular visit to skip'; end if;
  free_hours := coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48);
  hrs := extract(epoch from (v_job.scheduled_window - now())) / 3600;
  if hrs < free_hours then
    raise exception 'This visit is inside the %h cancellation window — cancel from the visit page or message us.', free_hours;
  end if;
  return public.cancel_job(v_job.id, 'Skipped regular visit');
end $$;
revoke all on function public.skip_next_visit() from public, anon;
grant execute on function public.skip_next_visit() to authenticated;

-- Centralized customer billing & receipts history across all cleans.
create or replace function public.customer_billing_history(p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  return jsonb_build_object(
    'total_paid', (select coalesce(sum(p.amount), 0) from payments p
                   where p.customer_id = auth.uid()
                     and ((p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund', 'tip', 'cancel_fee'))
                          or (p.status = 'refunded' and p.kind = 'refund'))),
    'unpaid_count', (select count(*) from jobs j
                     where j.customer_id = auth.uid()
                       and ((j.status <> 'cancelled' and (j.balance_status = 'failed' or j.deposit_status = 'failed'))
                            or exists (select 1 from payments px where px.job_id = j.id and px.kind = 'cancel_fee' and px.status = 'failed'))),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'job_id', p.job_id, 'amount', p.amount, 'kind', p.kind, 'status', p.status,
        'method_label', p.method_label, 'failure_message', p.failure_message, 'created_at', p.created_at,
        'job_status', j.status, 'booking_type', j.booking_type, 'service_tier', j.service_tier,
        'scheduled_window', j.scheduled_window, 'address', j.address
      ) order by p.created_at desc, p.id desc)
      from (
        select * from payments where customer_id = auth.uid()
        order by created_at desc, id desc
        limit v_limit offset v_offset
      ) p
      left join jobs j on j.id = p.job_id
    ), '[]'::jsonb)
  );
end $$;
revoke all on function public.customer_billing_history(integer, integer) from public, anon;
grant execute on function public.customer_billing_history(integer, integer) to authenticated;

-- Customer post-completion issue report (notifies all owners & appends private note).
create or replace function public.customer_report_issue(p_job_id uuid, p_details text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j jobs%rowtype;
  v_text text := nullif(left(btrim(coalesce(p_details, '')), 1000), '');
  v_label text; v_cust text; r record;
begin
  if v_text is null then raise exception 'Describe the issue so we can help'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null or j.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if j.status <> 'completed' then raise exception 'Use chat or touch-up while the clean is active'; end if;
  if coalesce(j.completed_at, j.approved_at, j.updated_at) < now() - interval '30 days' then
    raise exception 'Issues can be reported within 30 days of a clean';
  end if;
  v_label := public.notify_job_label(j.booking_type, j.service_tier);
  select coalesce(nullif(full_name, ''), 'A customer') into v_cust from profiles where id = j.customer_id;
  insert into job_owner_notes (job_id, note)
  values (j.id, 'Customer issue report: ' || v_text)
  on conflict (job_id) do update
    set note = left(job_owner_notes.note, 1800) || E'\nCustomer issue report: ' || left(v_text, 180),
        updated_at = now();
  for r in select id from profiles where role = 'owner' order by id loop
    perform public.notify(r.id, 'payment_alert', 'Customer reported an issue',
      left(format('%s reported an issue on %s: "%s"', v_cust, v_label, v_text), 240), j.id);
  end loop;
end $$;
revoke all on function public.customer_report_issue(uuid, text) from public, anon;
grant execute on function public.customer_report_issue(uuid, text) to authenticated;

-- ===========================================================================
-- 4. Crew Completeness (Profile, Withdraw Scope, Lockout Report, Period Earnings)
-- ===========================================================================
create or replace function public.save_crew_profile(
  p_address text default null,
  p_lat double precision default null,
  p_lng double precision default null,
  p_radius_miles integer default null,
  p_availability jsonb default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me profiles%rowtype;
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null or me.role <> 'crew' then raise exception 'Crews only'; end if;
  if p_lat is not null and p_lat not between -90 and 90 then raise exception 'Invalid location'; end if;
  if p_lng is not null and p_lng not between -180 and 180 then raise exception 'Invalid location'; end if;
  if p_radius_miles is not null and p_radius_miles not between 5 and 100 then
    raise exception 'Search radius must be between 5 and 100 miles';
  end if;
  if p_availability is not null and (jsonb_typeof(p_availability) <> 'object' or octet_length(p_availability::text) > 4096) then
    raise exception 'Invalid availability schedule';
  end if;
  update profiles set
    address = coalesce(nullif(left(btrim(coalesce(p_address, '')), 300), ''), address),
    lat = coalesce(p_lat, lat),
    lng = coalesce(p_lng, lng),
    crew_radius_miles = coalesce(p_radius_miles, crew_radius_miles),
    crew_availability = coalesce(p_availability, crew_availability)
  where id = me.id;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.save_crew_profile(text, double precision, double precision, integer, jsonb) from public, anon;
grant execute on function public.save_crew_profile(text, double precision, double precision, integer, jsonb) to authenticated;

-- Cleaner withdraws a pending scope adjustment before the customer responds.
create or replace function public.withdraw_scope_adjustment(p_adjustment_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_adj scope_adjustments%rowtype; v_job jobs%rowtype;
begin
  select * into v_adj from scope_adjustments where id = p_adjustment_id;
  if v_adj.id is null then raise exception 'Adjustment not found'; end if;
  select * into v_job from jobs where id = v_adj.job_id for update;
  if v_job.crew_id is distinct from auth.uid() and not public.is_owner() then
    raise exception 'Not your job';
  end if;
  select * into v_adj from scope_adjustments where id = p_adjustment_id for update;
  if v_adj.status <> 'pending' or v_job.status <> 'scope_adjustment_pending' then
    raise exception 'This request is no longer pending';
  end if;
  update scope_adjustments set status = 'rejected', responded_at = now() where id = v_adj.id;
  update jobs set status = v_adj.prev_status where id = v_job.id;
end $$;
revoke all on function public.withdraw_scope_adjustment(uuid) from public, anon;
grant execute on function public.withdraw_scope_adjustment(uuid) to authenticated;

-- Cleaner on-site reports customer not home / cannot access home once arrival window starts.
create or replace function public.crew_report_lockout(p_job_id uuid, p_note text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_job jobs%rowtype;
  v_note text := coalesce(nullif(left(btrim(coalesce(p_note, '')), 500), ''), 'Unable to access home at arrival window');
  v_crew text; v_label text; r record;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status <> 'accepted' then raise exception 'Lockout can only be reported before starting the clean'; end if;
  if coalesce((select live from app_settings where id = 1), false) and v_job.scheduled_window > now() then
    raise exception 'You can report a lockout once the arrival window has started';
  end if;
  select coalesce(nullif(full_name, ''), 'Your cleaner') into v_crew from profiles where id = auth.uid();
  v_label := public.notify_job_label(v_job.booking_type, v_job.service_tier);
  insert into job_owner_notes (job_id, note)
  values (v_job.id, format('Crew lockout report (%s): %s', v_crew, v_note))
  on conflict (job_id) do update
    set note = left(job_owner_notes.note, 1800) || E'\n' || format('Crew lockout (%s): %s', v_crew, left(v_note, 150)),
        updated_at = now();
  perform public.notify(v_job.customer_id, 'new_message', 'Your cleaner needs help getting in',
    left(format('%s is at your home for the %s and couldn''t get in: %s', v_crew, v_label, v_note), 240), v_job.id);
  for r in select id from profiles where role = 'owner' order by id loop
    perform public.notify(r.id, 'payment_alert', 'Cleaner cannot access home',
      left(format('%s reported lockout on %s: %s', v_crew, v_label, v_note), 240), v_job.id);
  end loop;
end $$;
revoke all on function public.crew_report_lockout(uuid, text) from public, anon;
grant execute on function public.crew_report_lockout(uuid, text) to authenticated;

-- ===========================================================================
-- 5. Crew Payroll Ledger & Owner Complete Operations
-- ===========================================================================
create table if not exists public.crew_payouts (
  id uuid primary key default gen_random_uuid(),
  crew_id uuid not null references public.profiles(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  jobs_count integer not null default 0 check (jobs_count >= 0),
  base_amount numeric(10,2) not null default 0,
  travel_amount numeric(10,2) not null default 0,
  tips_amount numeric(10,2) not null default 0,
  total_amount numeric(10,2) not null check (total_amount > 0),
  method text not null default 'Payroll' check (char_length(method) between 1 and 60),
  note text check (note is null or char_length(note) <= 500),
  paid_at timestamptz not null default now(),
  created_by uuid references public.profiles(id) on delete set null
);
create index if not exists crew_payouts_crew_idx on public.crew_payouts (crew_id, paid_at desc);
create index if not exists crew_payouts_created_by_idx on public.crew_payouts (created_by) where created_by is not null;
alter table public.crew_payouts enable row level security;
revoke all on public.crew_payouts from public, anon, authenticated;
grant select on public.crew_payouts to authenticated;

drop policy if exists crew_payouts_read on public.crew_payouts;
create policy crew_payouts_read on public.crew_payouts for select to authenticated
  using (crew_id = (select auth.uid()) or (select public.is_owner()));

-- Period-filtered cleaner earnings + payout history.
create or replace function public.crew_earnings_period(p_from date default null, p_to date default null) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_from timestamptz := p_from::timestamp at time zone 'America/Detroit';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'America/Detroit';
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'crew') then
    raise exception 'Only crews can view their earnings';
  end if;
  return (
    with done as (
      select j.id, j.crew_payout, j.tip_amount, j.travel_fee_cleaner,
             coalesce(j.approved_at, j.completed_at, j.submitted_at) as earned_at,
             j.scheduled_window, j.service_tier, j.booking_type, j.address
      from jobs j
      where j.crew_id = auth.uid() and j.status = 'completed'
        and (v_from is null or coalesce(j.approved_at, j.completed_at, j.submitted_at) >= v_from)
        and (v_to is null or coalesce(j.approved_at, j.completed_at, j.submitted_at) < v_to)
    )
    select jsonb_build_object(
      'total', (select coalesce(sum(crew_payout + tip_amount), 0) from done),
      'clean', (select coalesce(sum(greatest(0, crew_payout - travel_fee_cleaner)), 0) from done),
      'travel', (select coalesce(sum(travel_fee_cleaner), 0) from done),
      'tips', (select coalesce(sum(tip_amount), 0) from done),
      'jobs_count', (select count(*) from done),
      'paid_out_total', (select coalesce(sum(total_amount), 0) from crew_payouts where crew_id = auth.uid()),
      'payouts', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', cp.id, 'period_start', cp.period_start, 'period_end', cp.period_end,
          'jobs_count', cp.jobs_count, 'total_amount', cp.total_amount, 'method', cp.method,
          'note', cp.note, 'paid_at', cp.paid_at
        ) order by cp.paid_at desc)
        from (select * from crew_payouts where crew_id = auth.uid() order by paid_at desc limit 20) cp
      ), '[]'::jsonb)
    )
  );
end $$;
revoke all on function public.crew_earnings_period(date, date) from public, anon;
grant execute on function public.crew_earnings_period(date, date) to authenticated;

-- Owner Crew Payroll summary per cleaner for a selectable date range.
create or replace function public.owner_crew_payroll(p_from date default null, p_to date default null) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_from timestamptz := p_from::timestamp at time zone 'America/Detroit';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'America/Detroit';
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'crew_id', p.id,
      'full_name', p.full_name,
      'email', u.email,
      'phone', p.phone,
      'crew_active', p.crew_active,
      'jobs_count', coalesce(j.jobs_count, 0),
      'active_jobs', coalesce(a.active_jobs, 0),
      'base_amount', coalesce(j.base_amount, 0),
      'travel_amount', coalesce(j.travel_amount, 0),
      'tips_amount', coalesce(j.tips_amount, 0),
      'total_earned', coalesce(j.total_earned, 0),
      'paid_in_period', coalesce(cp.paid_in_period, 0),
      'rating_avg', r.rating_avg,
      'rating_count', coalesce(r.rating_count, 0)
    ) order by coalesce(j.total_earned, 0) desc, p.full_name)
    from profiles p
    left join auth.users u on u.id = p.id
    left join lateral (
      select count(*) as jobs_count,
             coalesce(sum(greatest(0, crew_payout - travel_fee_cleaner)), 0) as base_amount,
             coalesce(sum(travel_fee_cleaner), 0) as travel_amount,
             coalesce(sum(tip_amount), 0) as tips_amount,
             coalesce(sum(crew_payout + tip_amount), 0) as total_earned
      from jobs
      where crew_id = p.id and status = 'completed'
        and (v_from is null or coalesce(approved_at, completed_at, submitted_at) >= v_from)
        and (v_to is null or coalesce(approved_at, completed_at, submitted_at) < v_to)
    ) j on true
    left join lateral (
      select count(*) as active_jobs from jobs
      where crew_id = p.id and status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up')
    ) a on true
    left join lateral (
      select coalesce(sum(total_amount), 0) as paid_in_period from crew_payouts
      where crew_id = p.id
        and (p_from is null or period_end >= p_from)
        and (p_to is null or period_start <= p_to)
    ) cp on true
    left join lateral (
      select round(avg(rating), 2) as rating_avg, count(*) as rating_count from job_reviews
      where crew_id = p.id and created_at > now() - interval '90 days'
    ) r on true
    where p.role = 'crew'
  ), '[]'::jsonb);
end $$;
revoke all on function public.owner_crew_payroll(date, date) from public, anon;
grant execute on function public.owner_crew_payroll(date, date) to authenticated;

create or replace function public.owner_record_payout(
  p_crew_id uuid, p_from date, p_to date, p_amount numeric,
  p_method text default 'Payroll', p_note text default null
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_from timestamptz := p_from::timestamp at time zone 'America/Detroit';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'America/Detroit';
  v_jobs int; v_base numeric; v_travel numeric; v_tips numeric;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if not exists (select 1 from profiles where id = p_crew_id and role = 'crew') then
    raise exception 'Crew member not found';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 100000 then
    raise exception 'Enter a valid payout amount';
  end if;
  select count(*), coalesce(sum(greatest(0, crew_payout - travel_fee_cleaner)), 0),
         coalesce(sum(travel_fee_cleaner), 0), coalesce(sum(tip_amount), 0)
    into v_jobs, v_base, v_travel, v_tips
  from jobs
  where crew_id = p_crew_id and status = 'completed'
    and coalesce(approved_at, completed_at, submitted_at) >= v_from
    and coalesce(approved_at, completed_at, submitted_at) < v_to;

  insert into crew_payouts (crew_id, period_start, period_end, jobs_count, base_amount, travel_amount, tips_amount,
                            total_amount, method, note, created_by)
  values (p_crew_id, p_from, p_to, v_jobs, v_base, v_travel, v_tips,
          round(p_amount, 2), left(coalesce(nullif(btrim(p_method), ''), 'Payroll'), 60),
          nullif(left(btrim(coalesce(p_note, '')), 500), ''), auth.uid())
  returning id into v_id;

  perform private.log_audit('record_payout', 'crew_payout', v_id,
    jsonb_build_object('crew_id', p_crew_id, 'amount', round(p_amount, 2), 'from', p_from, 'to', p_to));
  perform public.notify(p_crew_id, 'job_paid_out', format('Payroll recorded: %s', private.money(round(p_amount, 2))),
    format('BrightClean recorded a %s payout (%s) for %s to %s.', private.money(round(p_amount, 2)),
           coalesce(nullif(btrim(p_method), ''), 'Payroll'), p_from, p_to), null, '{inapp,push}');
  return v_id;
end $$;
revoke all on function public.owner_record_payout(uuid, date, date, numeric, text, text) from public, anon;
grant execute on function public.owner_record_payout(uuid, date, date, numeric, text, text) to authenticated;

-- Owner Customers CRM directory (paged, searchable, filterable).
create or replace function public.owner_list_customers(
  p_search text default null, p_filter text default 'all', p_limit integer default 30, p_offset integer default 0
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_pat text := private.search_pattern(p_search);
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return (
    with base as (
      select p.id, p.full_name, u.email, p.phone, p.address, p.home_sqft, p.home_bedrooms, p.home_bathrooms,
             p.subscription_status, p.subscription_plan, p.recurring_paused, p.visit_weekday, p.visit_window,
             p.clean_credits, p.plan_visits_completed, p.baseline_job_id,
             p.card_brand, p.card_last4, p.created_at,
             coalesce(s.total_jobs, 0) as total_jobs,
             coalesce(s.completed_jobs, 0) as completed_jobs,
             coalesce(s.total_spend, 0) as total_spend,
             s.last_job_at,
             coalesce(s.unpaid_count, 0) as unpaid_count
      from profiles p
      left join auth.users u on u.id = p.id
      left join lateral (
        select count(*) filter (where j.status <> 'cancelled') as total_jobs,
               count(*) filter (where j.status = 'completed') as completed_jobs,
               coalesce(sum(j.estimated_price) filter (where j.status = 'completed'), 0) as total_spend,
               max(j.scheduled_window) as last_job_at,
               count(*) filter (where (j.status <> 'cancelled' and (j.balance_status = 'failed' or j.deposit_status = 'failed'))
                                   or exists (select 1 from payments px where px.job_id = j.id and px.kind = 'cancel_fee' and px.status = 'failed')) as unpaid_count
        from jobs j where j.customer_id = p.id
      ) s on true
      where p.role = 'customer'
        and (v_pat is null or p.full_name ilike v_pat or u.email ilike v_pat or p.phone ilike v_pat or p.address ilike v_pat)
        and case coalesce(p_filter, 'all')
              when 'subscribers' then p.subscription_status = 'active'
              when 'unpaid' then coalesce(s.unpaid_count, 0) > 0
              when 'new' then p.baseline_job_id is null
              else true
            end
    )
    select jsonb_build_object(
      'total', (select count(*) from base),
      'rows', coalesce((
        select jsonb_agg(row_to_json(x) order by x.unpaid_count desc, x.last_job_at desc nulls last, x.created_at desc)
        from (select * from base order by unpaid_count desc, last_job_at desc nulls last, created_at desc limit v_limit offset v_offset) x
      ), '[]'::jsonb)
    )
  );
end $$;
revoke all on function public.owner_list_customers(text, text, integer, integer) from public, anon;
grant execute on function public.owner_list_customers(text, text, integer, integer) to authenticated;

create or replace function public.owner_customer_detail(p_customer_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p profiles%rowtype; v_email text;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into p from profiles where id = p_customer_id and role = 'customer';
  if p.id is null then raise exception 'Customer not found'; end if;
  select email into v_email from auth.users where id = p.id;
  return jsonb_build_object(
    'profile', to_jsonb(p) || jsonb_build_object('email', v_email),
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', j.id, 'status', j.status, 'booking_type', j.booking_type, 'service_tier', j.service_tier,
        'scheduled_window', j.scheduled_window, 'estimated_price', j.estimated_price, 'tip_amount', j.tip_amount,
        'balance_status', j.balance_status, 'deposit_status', j.deposit_status, 'address', j.address,
        'crew_name', w.full_name
      ) order by j.scheduled_window desc, j.id desc)
      from (select * from jobs where customer_id = p.id order by scheduled_window desc, id desc limit 25) j
      left join profiles w on w.id = j.crew_id
    ), '[]'::jsonb)
  );
end $$;
revoke all on function public.owner_customer_detail(uuid) from public, anon;
grant execute on function public.owner_customer_detail(uuid) to authenticated;

-- Owner adjusts deep-clean credits with audit trail.
create or replace function public.owner_adjust_credits(p_customer_id uuid, p_delta integer, p_reason text) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_cur integer; v_next integer;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_delta is null or p_delta = 0 or p_delta not between -10 and 10 then
    raise exception 'Credit change must be between -10 and +10';
  end if;
  select clean_credits into v_cur from profiles where id = p_customer_id and role = 'customer' for update;
  if not found then raise exception 'Customer not found'; end if;
  v_next := greatest(0, v_cur + p_delta);
  update profiles set clean_credits = v_next where id = p_customer_id;
  perform private.log_audit('adjust_credits', 'profile', p_customer_id,
    jsonb_build_object('delta', p_delta, 'before', v_cur, 'after', v_next, 'reason', left(coalesce(p_reason, ''), 300)));
  if p_delta > 0 then
    perform public.notify(p_customer_id, 'job_completed', format('You received %s Deep Clean credit%s', p_delta, case when p_delta = 1 then '' else 's' end),
      coalesce(nullif(left(btrim(coalesce(p_reason, '')), 200), ''), 'BrightClean added a deep-clean credit to your account.'), null);
  end if;
  return v_next;
end $$;
revoke all on function public.owner_adjust_credits(uuid, integer, text) from public, anon;
grant execute on function public.owner_adjust_credits(uuid, integer, text) to authenticated;

-- Owner manual / partial refund on any job with succeeded payments.
create or replace function public.owner_issue_refund(p_job_id uuid, p_amount numeric, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j jobs%rowtype; v_amt numeric := round(coalesce(p_amount, 0), 2);
  v_paid numeric; v_refunded numeric; v_avail numeric;
  v_intent text; v_task uuid; v_payment uuid;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if v_amt <= 0 then raise exception 'Enter a refund amount above $0'; end if;

  select coalesce(sum(amount), 0) into v_paid from payments
  where job_id = j.id and status = 'succeeded' and kind in ('deposit', 'balance', 'adjustment', 'cancel_fee') and amount > 0;
  select coalesce(sum(abs(amount)), 0) into v_refunded from payments
  where job_id = j.id and kind = 'refund' and status in ('pending', 'succeeded', 'refunded');
  v_avail := round(v_paid - v_refunded, 2);
  if v_amt > v_avail then
    raise exception 'Maximum refundable amount on this clean is %', private.money(greatest(0, v_avail));
  end if;

  perform private.log_audit('issue_refund', 'job', j.id,
    jsonb_build_object('amount', v_amt, 'reason', left(coalesce(p_reason, ''), 300)));

  if j.payments_mode is distinct from 'stripe' then
    insert into payments (job_id, customer_id, amount, kind, status, method_label)
    values (j.id, j.customer_id, -v_amt, 'refund', 'succeeded', 'Manual refund');
    perform public.notify(j.customer_id, 'payment_succeeded', 'Refund issued',
      format('BrightClean issued a %s refund for your clean.', private.money(v_amt)), j.id);
    return jsonb_build_object('status', 'succeeded', 'amount', v_amt);
  end if;

  -- Prefer the largest succeeded Stripe payment intent on this job that covers v_amt.
  select stripe_payment_intent_id into v_intent from payments
  where job_id = j.id and status = 'succeeded' and stripe_payment_intent_id is not null and amount >= v_amt
  order by amount desc, created_at desc limit 1;
  if v_intent is null then
    select stripe_payment_intent_id into v_intent from payments
    where job_id = j.id and status = 'succeeded' and stripe_payment_intent_id is not null
    order by amount desc, created_at desc limit 1;
  end if;
  if v_intent is null then
    insert into payments (job_id, customer_id, amount, kind, status, method_label)
    values (j.id, j.customer_id, -v_amt, 'refund', 'succeeded', 'Manual offline refund');
    return jsonb_build_object('status', 'succeeded', 'amount', v_amt, 'offline', true);
  end if;

  insert into payment_tasks (job_id, customer_id, kind, amount, stripe_intent_id)
  values (j.id, j.customer_id, 'refund', v_amt, v_intent)
  returning id into v_task;
  insert into payments (job_id, customer_id, amount, kind, status, method_label)
  values (j.id, j.customer_id, -v_amt, 'refund', 'pending', private.card_label(j.customer_id))
  returning id into v_payment;
  update payment_tasks set payment_id = v_payment where id = v_task;
  perform private.kick_payments_once();
  return jsonb_build_object('status', 'pending', 'amount', v_amt, 'task_id', v_task);
end $$;
revoke all on function public.owner_issue_refund(uuid, numeric, text) from public, anon;
grant execute on function public.owner_issue_refund(uuid, numeric, text) to authenticated;

-- Owner single-call detail enrichment for JobDetailSheet (customer contact, access notes, scope adjustments, review).
create or replace function public.owner_job_detail(p_job_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare j jobs%rowtype; v_email text; v_phone text; v_access text;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id;
  if j.id is null then raise exception 'Job not found'; end if;
  select u.email, p.phone into v_email, v_phone from profiles p left join auth.users u on u.id = p.id where p.id = j.customer_id;
  select notes into v_access from job_access where job_id = j.id;
  return jsonb_build_object(
    'customer_email', v_email,
    'customer_phone', v_phone,
    'access_notes', v_access,
    'scope_adjustments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', s.id, 'proposed_price', s.proposed_price, 'proposed_duration_mins', s.proposed_duration_mins,
        'reason', s.reason, 'status', s.status, 'created_at', s.created_at, 'responded_at', s.responded_at
      ) order by s.created_at desc)
      from scope_adjustments s where s.job_id = j.id
    ), '[]'::jsonb),
    'review', (
      select jsonb_build_object('rating', r.rating, 'comment', r.comment, 'created_at', r.created_at)
      from job_reviews r where r.job_id = j.id
    ),
    'message_count', (select count(*) from messages where job_id = j.id)
  );
end $$;
revoke all on function public.owner_job_detail(uuid) from public, anon;
grant execute on function public.owner_job_detail(uuid) to authenticated;

-- Owner urgent alerts & period-filtered KPIs + job_id on demand points.
create or replace function public.owner_overview_insights(p_from date default null, p_to date default null) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_from timestamptz := p_from::timestamp at time zone 'America/Detroit';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'America/Detroit';
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return jsonb_build_object(
    'period_revenue', (select coalesce(sum(estimated_price), 0) from jobs
                       where status = 'completed'
                         and (v_from is null or coalesce(completed_at, scheduled_window) >= v_from)
                         and (v_to is null or coalesce(completed_at, scheduled_window) < v_to)),
    'period_payouts', (select coalesce(sum(crew_payout), 0) from jobs
                       where status = 'completed'
                         and (v_from is null or coalesce(completed_at, scheduled_window) >= v_from)
                         and (v_to is null or coalesce(completed_at, scheduled_window) < v_to)),
    'period_tips', (select coalesce(sum(tip_amount), 0) from jobs
                    where status = 'completed'
                      and (v_from is null or coalesce(completed_at, scheduled_window) >= v_from)
                      and (v_to is null or coalesce(completed_at, scheduled_window) < v_to)),
    'period_completed', (select count(*) from jobs
                         where status = 'completed'
                           and (v_from is null or coalesce(completed_at, scheduled_window) >= v_from)
                           and (v_to is null or coalesce(completed_at, scheduled_window) < v_to)),
    'unassigned_24h', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', j.id, 'scheduled_window', j.scheduled_window, 'address', j.address,
        'customer_name', c.full_name, 'estimated_price', j.estimated_price
      ) order by j.scheduled_window)
      from jobs j left join profiles c on c.id = j.customer_id
      where j.status = 'open' and j.scheduled_window <= now() + interval '24 hours'
        and j.scheduled_window >= now() - interval '6 hours'
    ), '[]'::jsonb),
    'pending_scope_count', (select count(*) from jobs where status = 'scope_adjustment_pending'),
    'touch_up_count', (select count(*) from jobs where status = 'touch_up'),
    'hub_stats', coalesce((
      select jsonb_agg(jsonb_build_object(
        'hub_id', h.id,
        'jobs_count', (select count(*) from jobs j where j.hub_id = h.id and j.status <> 'cancelled'),
        'completed_revenue', (select coalesce(sum(j.estimated_price), 0) from jobs j where j.hub_id = h.id and j.status = 'completed')
      )) from hubs h
    ), '[]'::jsonb)
  );
end $$;
revoke all on function public.owner_overview_insights(date, date) from public, anon;
grant execute on function public.owner_overview_insights(date, date) to authenticated;

-- Guard upsert_hub against invalid coords or deactivating the last active hub; add owner_delete_hub.
create or replace function public.upsert_hub(
  p_id uuid, p_name text, p_operator text, p_address text, p_lat double precision, p_lng double precision,
  p_free_radius_miles numeric default null, p_active boolean default true
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'Enter a hub name'; end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception 'Choose a valid hub address';
  end if;
  if p_free_radius_miles is not null and (p_free_radius_miles < 0 or p_free_radius_miles > 200) then
    raise exception 'Free travel radius must be between 0 and 200 miles';
  end if;
  if p_id is not null and coalesce(p_active, true) = false then
    if not exists (select 1 from hubs where active and id <> p_id) then
      raise exception 'Keep at least one active hub so customers can book';
    end if;
  end if;
  if p_id is null then
    insert into hubs (name, operator, address, lat, lng, free_radius_miles, active)
    values (left(btrim(p_name), 80), nullif(left(btrim(coalesce(p_operator, '')), 80), ''),
            left(btrim(coalesce(p_address, '')), 300), p_lat, p_lng, p_free_radius_miles, coalesce(p_active, true))
    returning id into v_id;
  else
    update hubs set
      name = left(btrim(p_name), 80),
      operator = nullif(left(btrim(coalesce(p_operator, '')), 80), ''),
      address = left(btrim(coalesce(p_address, '')), 300),
      lat = p_lat, lng = p_lng, free_radius_miles = p_free_radius_miles, active = coalesce(p_active, true)
    where id = p_id
    returning id into v_id;
    if v_id is null then raise exception 'Hub not found'; end if;
  end if;
  return v_id;
end $$;

create or replace function public.owner_delete_hub(p_hub_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if not exists (select 1 from hubs where id = p_hub_id) then raise exception 'Hub not found'; end if;
  if not exists (select 1 from hubs where active and id <> p_hub_id) then
    raise exception 'Cannot delete the last active hub';
  end if;
  if exists (select 1 from jobs where hub_id = p_hub_id and status not in ('completed', 'cancelled')) then
    raise exception 'Pause this hub instead — it has active cleans assigned to it';
  end if;
  delete from hubs where id = p_hub_id;
  perform private.log_audit('delete_hub', 'hub', p_hub_id, '{}'::jsonb);
end $$;
revoke all on function public.owner_delete_hub(uuid) from public, anon;
grant execute on function public.owner_delete_hub(uuid) to authenticated;

-- ===========================================================================
-- 6. Scheduled Data Retention Cleanup (Weekly Cron)
-- ===========================================================================
create or replace function private.cleanup_old_data() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare n_sess int := 0; n_notif int := 0; n_cron int := 0;
begin
  delete from checkout_sessions where status in ('expired', 'failed') and created_at < now() - interval '90 days';
  get diagnostics n_sess = row_count;
  delete from notifications where read_at is not null and created_at < now() - interval '180 days';
  get diagnostics n_notif = row_count;
  begin
    delete from cron.job_run_details where end_time < now() - interval '30 days';
    get diagnostics n_cron = row_count;
  exception when others then
    n_cron := 0;
  end;
  return jsonb_build_object('checkout_sessions', n_sess, 'notifications', n_notif, 'cron_runs', n_cron);
end $$;
revoke all on function private.cleanup_old_data() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if not exists (select 1 from cron.job where jobname = 'clearsweep-cleanup') then
      perform cron.schedule('clearsweep-cleanup', '0 7 * * 0', 'select private.cleanup_old_data()');
    end if;
  end if;
end $$;
