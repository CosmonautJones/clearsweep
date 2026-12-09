-- 1.5.0: missed-clean alerts.
--
-- Before: nothing noticed a booked clean that never started, or an open clean whose time came with
-- no cleaner. The owner's "Needs attention" box only looked 6 hours back, and cleaners still saw
-- offers on the Radar after the arrival window had ended.
--
-- 1. private.flag_overdue_jobs(), every 10 minutes (clearsweep-overdue):
--    - late_start: a booked (accepted) clean 30 minutes past the start of its arrival window and not
--      started. The owners and the assigned cleaner are told once. The customer is not told
--      automatically; the owner decides what to say.
--    - no_cleaner: an open clean with no cleaner. The owners are told from 2 hours before the window
--      starts; the customer is told once the window has started.
--    Only windows that started in the last 12 hours count, so old records never send a burst.
--    Nothing is cancelled or charged: money and deposits stay as they are, the owner decides.
-- 2. crew_radar_jobs() hides an offer whose arrival window has ended.
-- 3. owner_overview_insights() adds late_starts / late_start_count and missed_unfilled /
--    missed_unfilled_count for the owner's "Needs attention" box, newest first, 20 at most each.

-- Each alert goes out once per person and clean, like the two reminders.
drop index if exists public.notifications_once_idx;
create unique index notifications_once_idx on public.notifications (user_id, job_id, kind)
  where kind in ('review_reminder', 'visit_reminder', 'late_start', 'no_cleaner');

create or replace function private.flag_overdue_jobs() returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j record; o record; n int := 0;
  v_label text; v_when text; v_customer text;
begin
  -- Booked but not started, 30+ minutes into the arrival window.
  for j in
    select id, customer_id, crew_id, scheduled_window, booking_type, service_tier from jobs
    where status = 'accepted'
      and scheduled_window <= now() - interval '30 minutes'
      and scheduled_window > now() - interval '12 hours'
    order by scheduled_window, id
  loop
    v_label := public.notify_job_label(j.booking_type, j.service_tier);
    v_when := public.notify_when(j.scheduled_window);
    select coalesce(nullif(btrim(full_name), ''), 'A customer') into v_customer from profiles where id = j.customer_id;
    v_customer := coalesce(v_customer, 'A customer');
    for o in select id from profiles where role = 'owner' order by id loop
      if not exists (select 1 from notifications where user_id = o.id and job_id = j.id and kind = 'late_start') then
        perform public.notify(o.id, 'late_start', 'A clean hasn''t started',
          format('%s''s %s was due to start on %s and hasn''t been started yet.', v_customer, v_label, v_when), j.id);
        n := n + (select count(*) from notifications where user_id = o.id and job_id = j.id and kind = 'late_start')::int;
      end if;
    end loop;
    if j.crew_id is not null
       and not exists (select 1 from notifications where user_id = j.crew_id and job_id = j.id and kind = 'late_start') then
      perform public.notify(j.crew_id, 'late_start', 'Your clean hasn''t started',
        format('Your %s was due to start on %s. Tap Start cleaning when you arrive, or hand it back if you can''t make it.', v_label, v_when), j.id);
      n := n + (select count(*) from notifications where user_id = j.crew_id and job_id = j.id and kind = 'late_start')::int;
    end if;
  end loop;

  -- Open with no cleaner: owners from 2 hours before the window, the customer once it has started.
  for j in
    select id, customer_id, scheduled_window, booking_type, service_tier from jobs
    where status = 'open'
      and scheduled_window <= now() + interval '2 hours'
      and scheduled_window > now() - interval '12 hours'
    order by scheduled_window, id
  loop
    v_label := public.notify_job_label(j.booking_type, j.service_tier);
    v_when := public.notify_when(j.scheduled_window);
    select coalesce(nullif(btrim(full_name), ''), 'A customer') into v_customer from profiles where id = j.customer_id;
    v_customer := coalesce(v_customer, 'A customer');
    for o in select id from profiles where role = 'owner' order by id loop
      if not exists (select 1 from notifications where user_id = o.id and job_id = j.id and kind = 'no_cleaner') then
        perform public.notify(o.id, 'no_cleaner', 'No cleaner yet',
          format('%s''s %s on %s has no cleaner. Assign one or let the customer know.', v_customer, v_label, v_when), j.id);
        n := n + (select count(*) from notifications where user_id = o.id and job_id = j.id and kind = 'no_cleaner')::int;
      end if;
    end loop;
    if j.scheduled_window <= now()
       and not exists (select 1 from notifications where user_id = j.customer_id and job_id = j.id and kind = 'no_cleaner') then
      perform public.notify(j.customer_id, 'no_cleaner', 'Still finding your cleaner',
        format('We haven''t confirmed a cleaner for your %s on %s yet. You''ll get a message as soon as one is assigned.', v_label, v_when), j.id);
      n := n + (select count(*) from notifications where user_id = j.customer_id and job_id = j.id and kind = 'no_cleaner')::int;
    end if;
  end loop;
  return n;
end $$;
revoke all on function private.flag_overdue_jobs() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if not exists (select 1 from cron.job where jobname = 'clearsweep-overdue') then
      perform cron.schedule('clearsweep-overdue', '*/10 * * * *', 'select private.flag_overdue_jobs()');
    end if;
  end if;
end $$;

-- Radar: hide offers whose arrival window has ended.
create or replace function public.crew_radar_jobs(p_radius_miles numeric default 50) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  me profiles%rowtype;
  v_rad numeric := least(200, greatest(coalesce(p_radius_miles, 50), 5));
begin
  select * into me from profiles where id = auth.uid();
  if me.id is null or me.role <> 'crew' or not me.crew_active then
    raise exception 'Active crews only';
  end if;
  return (
    select coalesce(jsonb_agg(x.row order by x.dist nulls last, x.scheduled_window, x.id), '[]'::jsonb)
    from (
      select j.id, j.scheduled_window,
             case when me.lat is not null and me.lng is not null and j.lat is not null and j.lng is not null
                  then round(public.miles_between(me.lat, me.lng, j.lat, j.lng), 1)
                  else j.distance_miles end as dist,
             jsonb_build_object(
               'id', j.id,
               'status', j.status,
               'booking_type', j.booking_type,
               'service_tier', j.service_tier,
               'scheduled_window', j.scheduled_window,
               'scheduled_end', j.scheduled_end,
               'crew_payout', j.crew_payout,
               'travel_fee_cleaner', j.travel_fee_cleaner,
               'estimated_duration_mins', j.estimated_duration_mins,
               'labor_hours', j.labor_hours,
               'sqft', j.sqft,
               'bedrooms', j.bedrooms,
               'bathrooms', j.bathrooms,
               'flooring', j.flooring,
               'condition', j.condition,
               'rush', j.rush,
               'distance_miles', case when me.lat is not null and me.lng is not null and j.lat is not null and j.lng is not null
                                      then round(public.miles_between(me.lat, me.lng, j.lat, j.lng), 1)
                                      else j.distance_miles end,
               'address', private.area_label(j.address),
               'address_redacted', true,
               'lat', private.jitter_coord(j.id, j.lat, 'lat'),
               'lng', private.jitter_coord(j.id, j.lng, 'lng'),
               'room_count', (select count(*) from job_rooms r where r.job_id = j.id),
               'job_rooms', coalesce((
                 select jsonb_agg(jsonb_build_object(
                   'id', r.id, 'room_name', r.room_name, 'room_type', r.room_type,
                   'sort_order', r.sort_order, 'checkpoints', r.checkpoints
                 ) order by r.sort_order, r.id)
                 from job_rooms r where r.job_id = j.id
               ), '[]'::jsonb)
             ) as row
      from jobs j
      where j.status = 'open'
        -- 1.5.0: an offer whose arrival window has ended is no longer shown.
        and coalesce(j.scheduled_end, j.scheduled_window + interval '4 hours') > now()
        and (me.lat is null or me.lng is null or j.lat is null or j.lng is null
             or public.miles_between(me.lat, me.lng, j.lat, j.lng) <= greatest(v_rad, 50))
      order by j.scheduled_window, j.id
      limit 100
    ) x
  );
end $$;
revoke all on function public.crew_radar_jobs(numeric) from public, anon;
grant execute on function public.crew_radar_jobs(numeric) to authenticated;

-- Owner insights: late starts and missed unfilled cleans.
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
    -- 1.5.0: booked cleans that should have started 30+ minutes ago and haven't (last 7 days), newest first.
    'late_starts', coalesce((
      select jsonb_agg(x.o order by x.w desc)
      from (
        select j.scheduled_window as w, jsonb_build_object(
          'id', j.id, 'scheduled_window', j.scheduled_window, 'address', j.address,
          'customer_name', c.full_name, 'crew_name', cr.full_name, 'estimated_price', j.estimated_price
        ) as o
        from jobs j
        left join profiles c on c.id = j.customer_id
        left join profiles cr on cr.id = j.crew_id
        where j.status = 'accepted'
          and j.scheduled_window <= now() - interval '30 minutes'
          and j.scheduled_window > now() - interval '7 days'
        order by j.scheduled_window desc limit 20
      ) x
    ), '[]'::jsonb),
    'late_start_count', (select count(*) from jobs
                         where status = 'accepted'
                           and scheduled_window <= now() - interval '30 minutes'
                           and scheduled_window > now() - interval '7 days'),
    -- 1.5.0: cleans whose time came and went with no cleaner (older than unassigned_24h shows; last 14 days), newest first.
    'missed_unfilled', coalesce((
      select jsonb_agg(x.o order by x.w desc)
      from (
        select j.scheduled_window as w, jsonb_build_object(
          'id', j.id, 'scheduled_window', j.scheduled_window, 'address', j.address,
          'customer_name', c.full_name, 'estimated_price', j.estimated_price
        ) as o
        from jobs j left join profiles c on c.id = j.customer_id
        where j.status = 'open'
          and j.scheduled_window < now() - interval '6 hours'
          and j.scheduled_window > now() - interval '14 days'
        order by j.scheduled_window desc limit 20
      ) x
    ), '[]'::jsonb),
    'missed_unfilled_count', (select count(*) from jobs
                              where status = 'open'
                                and scheduled_window < now() - interval '6 hours'
                                and scheduled_window > now() - interval '14 days'),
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
