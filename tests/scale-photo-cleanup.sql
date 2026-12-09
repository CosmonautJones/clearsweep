-- 1.8.0 (migration 20261209000029): photo retention and the 12-month demand map. Run against a
-- migrated, disposable *demo* database with psql -v ON_ERROR_STOP=1. Rolls back.
begin;

create function pg_temp.mkjob(p_customer uuid, p_status text, p_done timestamptz) returns uuid
language sql as $$
  insert into public.jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, lat, lng, estimated_price, clean_subtotal, crew_payout, deposit_amount, completed_at, quote)
  values (p_customer, p_status, 'one_time', 'standard', p_done - interval '3 hours', p_done,
    '1 Main St, Ypsilanti', 42.2412345, -83.61, 200, 200, 150, 100, case when p_status = 'completed' then p_done end,
    jsonb_build_object('clean_subtotal', 200, 'rush_fee', 0, 'travel_fee_cleaner', 0, 'crew_payout', 150,
                       'cancel_free_hours', 48, 'lines', '[]'::jsonb))
  returning id;
$$;

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('c1800000-0000-4000-8000-000000000001', 'cust18@example.invalid', now(), '{"full_name":"Cora Customer"}');

do $$
declare
  c uuid := 'c1800000-0000-4000-8000-000000000001';
  old_job uuid; new_job uuid; open_job uuid; r_old uuid; r_new uuid; b jsonb; paths text[]; n int; owner uuid;
begin
  old_job := pg_temp.mkjob(c, 'completed', now() - interval '200 days');
  new_job := pg_temp.mkjob(c, 'completed', now() - interval '20 days');
  open_job := pg_temp.mkjob(c, 'open', now() + interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_photo_url, crew_before_photo_url, crew_after_photo_url)
  values (old_job, 'Kitchen', 0, 'sb://job-photos/t18/old-cust.jpg', 'sb://job-photos/t18/old-before.jpg', 'https://example.invalid/demo.jpg')
  returning id into r_old;
  insert into job_rooms (job_id, room_name, sort_order, crew_after_photo_url)
  values (new_job, 'Kitchen', 0, 'sb://job-photos/t18/new-after.jpg') returning id into r_new;
  insert into job_photos (job_id, room_id, stage, checkpoint, url, created_by)
  values (old_job, r_old, 'after', 'Sink', 'sb://job-photos/t18/old-extra.jpg', c),
         (new_job, r_new, 'after', 'Sink', 'sb://job-photos/t18/new-extra.jpg', c);

  -- 1. Only the old clean's stored photos are due; demo links and recent cleans are left alone.
  b := public.photo_cleanup_batch(1000);
  select array_agg(x order by x) into paths from jsonb_array_elements_text(b -> 'paths') x where x like 't18/%';
  if paths is distinct from array['t18/old-before.jpg', 't18/old-cust.jpg', 't18/old-extra.jpg'] then
    raise exception 'test 1: due paths were %', paths;
  end if;

  -- 2. A longer retention setting keeps them.
  update app_settings set photo_keep_days = 365 where id = 1;
  b := public.photo_cleanup_batch(1000);
  if exists (select 1 from jsonb_array_elements_text(b -> 'paths') x where x like 't18/%') then
    raise exception 'test 2: photos due despite a 365-day setting';
  end if;
  update app_settings set photo_keep_days = 180 where id = 1;

  -- 3. Forgetting removes the references and nothing else.
  n := public.photo_cleanup_forget(paths);
  if n <> 2 then raise exception 'test 3: % rows changed, expected 2', n; end if;
  if exists (select 1 from job_photos where job_id = old_job) then raise exception 'test 3: old photo row kept'; end if;
  if (select customer_photo_url is not null or crew_before_photo_url is not null or crew_after_photo_url is null
      from job_rooms where id = r_old) then
    raise exception 'test 3: old room references wrong';
  end if;
  if not exists (select 1 from job_photos where job_id = new_job)
     or (select crew_after_photo_url from job_rooms where id = r_new) is null then
    raise exception 'test 3: recent photos were touched';
  end if;

  -- 4. Only the service role may call the cleanup functions.
  if has_function_privilege('authenticated', 'public.photo_cleanup_batch(integer)', 'execute')
     or has_function_privilege('authenticated', 'public.photo_cleanup_forget(text[])', 'execute')
     or has_function_privilege('anon', 'public.photo_cleanup_forget(text[])', 'execute') then
    raise exception 'test 4: cleanup functions are callable by users';
  end if;

  -- 5. The demand map: open and recent cleans are on it, a clean finished 400 days ago is not.
  update jobs set completed_at = now() - interval '400 days', scheduled_window = now() - interval '400 days'
  where id = old_job;
  select id into owner from profiles where role = 'owner' limit 1;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', owner, 'role', 'authenticated')::text, true);
  b := public.owner_overview();
  n := (select count(*) from jsonb_array_elements(b -> 'demand') d where (d ->> 'lat')::numeric = 42.2412345);
  if n <> 2 then raise exception 'test 5: % of the test cleans on the map, expected 2', n; end if;
end $$;

rollback;
