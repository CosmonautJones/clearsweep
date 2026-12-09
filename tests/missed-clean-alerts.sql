-- 1.5.0 (migration 20261208000026): missed-clean alerts, the Radar hiding ended offers, and the
-- owner's overdue lists. Run against a migrated, disposable *demo* database with
-- psql -v ON_ERROR_STOP=1. Rolls back.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.mkjob(p_customer uuid, p_crew uuid, p_status text, p_window timestamptz) returns uuid
language sql as $$
  insert into public.jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, estimated_price, clean_subtotal, crew_payout, deposit_amount, accepted_at, quote)
  values (p_customer, p_crew, p_status, 'one_time', 'standard', p_window, p_window + interval '3 hours',
    '1 Main St, Ypsilanti', 200, 200, 150, 100, case when p_crew is not null then now() end,
    jsonb_build_object('clean_subtotal', 200, 'rush_fee', 0, 'travel_fee_cleaner', 0, 'crew_payout', 150,
                       'cancel_free_hours', 48, 'lines', '[]'::jsonb))
  returning id;
$$;
create function pg_temp.sent(p_user uuid, p_job uuid, p_kind text) returns int language sql as $$
  select count(*)::int from public.notifications where user_id = p_user and job_id = p_job and kind = p_kind;
$$;

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('c1500000-0000-4000-8000-000000000001', 'cust15@example.invalid', now(), '{"full_name":"Cora Customer"}'),
  ('c1500000-0000-4000-8000-000000000002', 'crew15@example.invalid', now(), '{"full_name":"Remy Cleaner"}'),
  ('c1500000-0000-4000-8000-000000000003', 'boss15@example.invalid', now(), '{"full_name":"Olive Owner"}');
update profiles set role = 'crew', crew_active = true where id = 'c1500000-0000-4000-8000-000000000002';
update profiles set role = 'owner' where id = 'c1500000-0000-4000-8000-000000000003';

create temp table t (name text primary key, id uuid);

do $$
declare
  cora uuid := 'c1500000-0000-4000-8000-000000000001'; remy uuid := 'c1500000-0000-4000-8000-000000000002';
  olive uuid := 'c1500000-0000-4000-8000-000000000003';
  late uuid; fresh uuid; old uuid; soon uuid; started uuid; later uuid; week uuid; missed uuid;
  r jsonb;
begin
  late    := pg_temp.mkjob(cora, remy, 'accepted', now() - interval '45 minutes');
  fresh   := pg_temp.mkjob(cora, remy, 'accepted', now() - interval '10 minutes');
  old     := pg_temp.mkjob(cora, remy, 'accepted', now() - interval '13 hours');
  week    := pg_temp.mkjob(cora, remy, 'accepted', now() - interval '2 days');
  soon    := pg_temp.mkjob(cora, null, 'open', now() + interval '1 hour');
  started := pg_temp.mkjob(cora, null, 'open', now() - interval '1 hour');
  later   := pg_temp.mkjob(cora, null, 'open', now() + interval '3 hours');
  missed  := pg_temp.mkjob(cora, null, 'open', now() - interval '8 hours');
  insert into t values ('late', late), ('started', started), ('soon', soon), ('missed', missed), ('later', later);

  -- 1. Only the cron (database owner) may run the flagger.
  assert not has_function_privilege('authenticated', 'private.flag_overdue_jobs()', 'execute'), 'signed-in users cannot run it';
  assert not has_function_privilege('anon', 'private.flag_overdue_jobs()', 'execute'), 'anon cannot run it';
  assert (select count(*) from cron.job where jobname = 'clearsweep-overdue' and schedule = '*/10 * * * *') = 1, 'scheduled every 10 minutes';

  perform private.flag_overdue_jobs();

  -- 2. Late start: owner and cleaner, once; not the customer; not before 30 min; not after 12 h.
  assert pg_temp.sent(olive, late, 'late_start') = 1, 'owner told of a late start';
  assert pg_temp.sent(remy, late, 'late_start') = 1, 'cleaner told of a late start';
  assert pg_temp.sent(cora, late, 'late_start') = 0, 'customer not told automatically';
  assert pg_temp.sent(olive, fresh, 'late_start') = 0, 'not before 30 minutes';
  assert pg_temp.sent(olive, old, 'late_start') = 0, 'nothing for windows older than 12 hours';
  assert pg_temp.sent(olive, week, 'late_start') = 0, 'no burst from old records';

  -- 3. No cleaner: owner from 2 h before, customer once the window starts.
  assert pg_temp.sent(olive, soon, 'no_cleaner') = 1, 'owner told 1 h before with no cleaner';
  assert pg_temp.sent(cora, soon, 'no_cleaner') = 0, 'customer not told before the window';
  assert pg_temp.sent(olive, started, 'no_cleaner') = 1, 'owner told once the window has started';
  assert pg_temp.sent(cora, started, 'no_cleaner') = 1, 'customer told once the window has started';
  assert pg_temp.sent(olive, later, 'no_cleaner') = 0, 'not more than 2 h ahead';
  assert (select body from notifications where user_id = cora and job_id = started and kind = 'no_cleaner')
         like 'We haven''t confirmed a cleaner for your standard clean on %', 'customer wording';

  -- 4. Running again sends nothing new, even after the 10-minute merge window.
  update notifications set created_at = created_at - interval '1 hour' where job_id in (late, soon, started);
  perform private.flag_overdue_jobs();
  assert pg_temp.sent(olive, late, 'late_start') = 1 and pg_temp.sent(remy, late, 'late_start') = 1, 'late start once';
  assert pg_temp.sent(cora, started, 'no_cleaner') = 1 and pg_temp.sent(olive, started, 'no_cleaner') = 1, 'no cleaner once';
  begin
    insert into notifications (user_id, job_id, kind, title, body, channels) values (olive, late, 'late_start', 'x', 'y', '{inapp}');
    raise exception 'duplicate late_start was allowed';
  exception when unique_violation then null;
  end;


  -- 5. Radar: an offer whose window has ended is hidden; a live or upcoming one is shown.
  perform pg_temp.as_user(remy);
  r := public.crew_radar_jobs(50);
  assert not exists (select 1 from jsonb_array_elements(r) e where (e ->> 'id')::uuid = missed), 'ended offer hidden';
  assert exists (select 1 from jsonb_array_elements(r) e where (e ->> 'id')::uuid = started), 'offer still inside its window shown';
  assert exists (select 1 from jsonb_array_elements(r) e where (e ->> 'id')::uuid = later), 'upcoming offer shown';

  -- 6. Owner insights: late starts (last 7 days) and missed unfilled (older than 6 h, last 14 days).
  perform pg_temp.as_user(olive);
  r := public.owner_overview_insights(null, null);
  assert exists (select 1 from jsonb_array_elements(r -> 'late_starts') e where (e ->> 'id')::uuid = late
                 and e ->> 'crew_name' = 'Remy Cleaner' and e ->> 'customer_name' = 'Cora Customer'), 'late start listed with names';
  assert (r -> 'late_starts' -> 0 ->> 'id')::uuid = late, 'newest late start first';
  assert (r ->> 'late_start_count')::int >= 2, 'the two-day-old late start is counted';
  assert not exists (select 1 from jsonb_array_elements(r -> 'late_starts') e where (e ->> 'id')::uuid = fresh), 'not yet 30 minutes late, not listed';
  assert exists (select 1 from jsonb_array_elements(r -> 'missed_unfilled') e where (e ->> 'id')::uuid = missed), 'missed clean listed';
  assert not exists (select 1 from jsonb_array_elements(r -> 'missed_unfilled') e where (e ->> 'id')::uuid = started), 'recent one stays in unassigned_24h';
  assert exists (select 1 from jsonb_array_elements(r -> 'unassigned_24h') e where (e ->> 'id')::uuid = started), 'recent one in unassigned_24h';
  assert (r ->> 'late_start_count')::int >= 2 and (r ->> 'missed_unfilled_count')::int >= 1, 'counts';
  assert jsonb_array_length(r -> 'late_starts') <= 20 and jsonb_array_length(r -> 'missed_unfilled') <= 20, 'lists capped at 20';

  -- 7. Not for cleaners or customers.
  perform pg_temp.as_user(remy);
  begin
    perform public.owner_overview_insights(null, null);
    raise exception 'cleaner read owner insights';
  exception when others then
    if sqlerrm <> 'Owners only' then raise; end if;
  end;
end $$;

rollback;
