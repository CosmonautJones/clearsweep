-- Polish 0.7.0 (migration 20261203000020): cleaner vetting and its gate, card removal, the
-- owner-set booking horizon, invite emails, privileges, reset_demo / go_live.
-- Run against a migrated disposable Supabase *demo* database with psql -v ON_ERROR_STOP=1.
-- No Stripe call and no email is made anywhere: the functions under test are what the
-- server routes call before / after they talk to Stripe or the mail provider.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;
-- No signed-in user: what the service role, pg_cron and the SQL editor look like to auth.uid().
create function pg_temp.as_nobody() returns void language sql as $$
  select set_config('request.jwt.claims', '', true);
$$;

-- Runs p_sql as the current role and requires it to fail with exactly this message (and state).
create function pg_temp.fails(p_sql text, p_message text, p_state text default null) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlerrm = p_message and (p_state is null or sqlstate = p_state) then return; end if;
    raise exception 'expected "%" from [%] but got % "%"', p_message, p_sql, sqlstate, sqlerrm;
  end;
  raise exception 'expected "%" from [%] but it succeeded', p_message, p_sql;
end $$;
-- Requires p_sql to be refused for lack of privilege.
create function pg_temp.denied(p_sql text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when insufficient_privilege then
    return;
  end;
  raise exception 'expected permission denied from [%] but it succeeded', p_sql;
end $$;

-- Values carried between blocks.
create temp table ctx (k text primary key, v text);
grant select, insert, update on ctx to public;
create function pg_temp.put(p_k text, p_v text) returns void language sql as $$
  insert into ctx values (p_k, p_v) on conflict (k) do update set v = excluded.v;
$$;
create function pg_temp.getu(p_k text) returns uuid language sql as $$ select v::uuid from ctx where k = p_k; $$;

-- 10:00 in Detroit, p_days calendar days from today (Detroit): the unit the horizon counts in.
create function pg_temp.day(p_days integer, p_time time default '10:00') returns timestamptz language sql as $$
  select (((now() at time zone 'America/Detroit')::date + p_days) + p_time) at time zone 'America/Detroit';
$$;

-- The confirm_clean arguments for a booking the customer has just been quoted, with consent.
create function pg_temp.payload(p_user uuid, p_slot timestamptz) returns jsonb
language plpgsql as $$
declare q jsonb; v_prev text := current_setting('request.jwt.claims', true);
begin
  perform pg_temp.as_user(p_user);
  q := public.quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, p_slot, null);
  perform set_config('request.jwt.claims', coalesce(v_prev, ''), true);
  return jsonb_build_object(
    'p_expected_total', q -> 'total', 'p_expected_deposit', q -> 'deposit', 'p_expected_cancel_hours', q -> 'cancel_free_hours',
    'p_booking_type', 'one_time', 'p_tier', 'standard', 'p_address', '918 Quartz Lane, Ypsilanti, MI', 'p_lat', 42.25, 'p_lng', -83.6,
    'p_sqft', 1200, 'p_bedrooms', 2, 'p_bathrooms', 1, 'p_flooring', '[]'::jsonb, 'p_condition', 'moderate',
    'p_scheduled_window', p_slot, 'p_scheduled_end', p_slot + interval '3 hours', 'p_layout_notes', null,
    'p_rooms', jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'room_type', 'kitchen',
                 'customer_photo_url', 'sb://job-photos/' || p_user || '/rooms/k.jpg')),
    'p_plan', null, 'consent', true);
end $$;

-- A simulated booking by the signed-in customer (the demo's confirm_clean), request id given.
create function pg_temp.book(p_user uuid, p_slot timestamptz, p_request uuid default gen_random_uuid()) returns uuid
language plpgsql as $$
declare p jsonb := pg_temp.payload(p_user, p_slot);
begin
  return public.confirm_clean(p_request, (p ->> 'p_expected_total')::numeric, (p ->> 'p_expected_deposit')::numeric,
    (p ->> 'p_expected_cancel_hours')::numeric, 'one_time', 'standard', '918 Quartz Lane, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1,
    '{}', 'moderate', p_slot, p_slot + interval '3 hours', null, p -> 'p_rooms', null);
end $$;

-- prepare -> attach -> finalize for exactly the deposit, as the routes would. Returns the job.
create function pg_temp.checkout(p_user uuid, p_slot timestamptz, p_intent text, p_last4 text default '4242') returns uuid
language plpgsql as $$
declare req uuid := gen_random_uuid(); r jsonb; f jsonb;
begin
  r := public.pay_prepare_checkout(p_user, req, pg_temp.payload(p_user, p_slot));
  perform public.pay_attach_checkout_intent(req, p_user, p_intent,
    coalesce(r ->> 'stripe_customer_id', 'cus_' || replace(p_user::text, '-', '')));
  f := public.pay_finalize_checkout(req, p_intent, (r ->> 'deposit_cents')::integer, 'visa', p_last4);
  if f ->> 'status' <> 'booked' then raise exception 'checkout helper: %', f; end if;
  return (f ->> 'job_id')::uuid;
end $$;

-- ---------------------------------------------------------------------------
-- Fixtures (as the database owner)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('9d000000-0000-4000-8000-000000000001', 'cora@example.invalid', now(), '{"full_name":"Cora Customer"}'),
  ('9d000000-0000-4000-8000-000000000002', 'dee@example.invalid', now(), '{"full_name":"Dee Other"}'),
  ('9d000000-0000-4000-8000-000000000003', 'kit@example.invalid', now(), '{"full_name":"Kit Cleared"}'),
  ('9d000000-0000-4000-8000-000000000004', 'lou@example.invalid', now(), '{"full_name":"Lou Unchecked"}'),
  ('9d000000-0000-4000-8000-000000000005', 'boss20@example.invalid', now(), '{"full_name":"Real Owner"}'),
  ('9d000000-0000-4000-8000-000000000006', 'pia@example.invalid', now(), '{"full_name":"Pia Plan"}'),
  ('9d000000-0000-4000-8000-000000000007', 'ravi@example.invalid', now(), '{"full_name":"Ravi Remove"}');
insert into storage.objects (bucket_id, name)
select 'job-photos', u.id || '/rooms/k.jpg' from auth.users u where u.id::text like '9d000000-%';
update profiles set role = 'crew', crew_active = true
where id in ('9d000000-0000-4000-8000-000000000003', '9d000000-0000-4000-8000-000000000004');
update hubs set active = false where id <> 'bbbbbbbb-0000-4000-8000-000000000001';
-- Cora is an existing client: her baseline Deep Clean was done a month ago, so she can book one-time cleans.
insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
  address, lat, lng, sqft, bedrooms, bathrooms, flooring, condition, completed_at)
values ('9d000000-0000-4000-8000-0000000000b1', '9d000000-0000-4000-8000-000000000001', 'completed', 'baseline_deep', 'deep',
  now() - interval '30 days', now() - interval '30 days' + interval '5 hours',
  '918 Quartz Lane, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', now() - interval '30 days' + interval '6 hours');
update profiles set baseline_job_id = '9d000000-0000-4000-8000-0000000000b1' where id = '9d000000-0000-4000-8000-000000000001';

-- ---------------------------------------------------------------------------
-- 1. An existing database after the migration: defaults, nothing changed for the demo
-- ---------------------------------------------------------------------------
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  jordan uuid := '22222222-2222-4222-8222-222222222222';
  owner uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  q jsonb; j uuid; crew jsonb;
begin
  assert (select not require_crew_vetting and payments_mode = 'simulated' and not live from app_settings where id = 1),
    'the gate starts off';
  assert (select max_days_ahead = 90 from rate_card where id = 1), 'the default horizon is 90 days';
  assert (select count(*) from crew_vetting) = 0, 'nobody is vetted until the owner says so';
  assert (select count(*) from crew_invites where emailed_at is not null or email_count <> 0) = 0;
  assert exists (select 1 from jobs) and exists (select 1 from profiles where role = 'crew'), 'the base has rows';

  -- The quote carries the horizon; the quote stored on a job keeps the keys it always had.
  perform pg_temp.as_user(cora);
  q := public.quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, pg_temp.day(6), null);
  assert (q ->> 'max_days_ahead')::int = 90 and q ? 'max_service_miles' and (q ->> 'total')::numeric > 0, 'quote_job returns max_days_ahead';
  j := pg_temp.book(cora, pg_temp.day(6));
  assert (select not quote ? 'max_days_ahead' and quote ? 'total' and payments_mode = 'simulated' from jobs where id = j),
    'the stored quote is unchanged';
  perform pg_temp.put('j_demo', j::text);

  -- With the gate off an unvetted cleaner claims and is assigned exactly as before.
  perform pg_temp.as_user(jordan);
  perform public.accept_job(j);
  assert (select status = 'accepted' and crew_id = jordan from jobs where id = j);
  perform public.release_job(j);
  perform pg_temp.as_user(owner);
  perform public.assign_job(j, jordan);
  assert (select status = 'accepted' and crew_id = jordan from jobs where id = j);
  -- No badges for a cleaner nobody has checked.
  perform pg_temp.as_user(cora);
  assert public.job_cleaner_badges(j) is null, 'no vetting row, no badges';

  perform pg_temp.as_user(owner);
  crew := public.list_crew();
  assert (crew -> 'require_vetting') = 'false'::jsonb;
  assert (select bool_and(m -> 'vetting' = '{"id_checked": false, "background_checked": false, "insured": false, "note": null, "checked_at": null, "cleared": false}'::jsonb)
          from jsonb_array_elements(crew -> 'members') m), 'an unchecked cleaner has an all-false checklist';
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 2. Privileges
-- ---------------------------------------------------------------------------
do $$
declare
  f text; got text[];
  service_fns text[] := array['public.pay_clear_card(uuid)', 'public.invite_for_email(uuid,uuid)', 'public.invite_mark_emailed(uuid)'];
  client_fns text[] := array['public.owner_set_crew_vetting(uuid,boolean,boolean,boolean,text)',
    'public.owner_set_require_vetting(boolean)', 'public.job_cleaner_badges(uuid)',
    -- replaced or re-created here: they must have kept / been given their grant
    'public.accept_job(uuid)', 'public.assign_job(uuid,uuid)', 'public.list_crew()',
    'public.reschedule_job(uuid,timestamptz,timestamptz)', 'public.reset_demo()',
    'public.quote_job(text,text,integer,integer,numeric,text[],text,double precision,double precision,timestamptz,text)',
    'public.save_rate_card(jsonb,timestamptz)',
    'public.confirm_clean(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)'];
  internal text[] := array[
    'public.confirm_clean_checked(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)',
    'public.confirm_clean_window(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)',
    'public.reset_demo_payments()', 'public.go_live_payments(text)', 'public.go_live(text)',
    'public.arrival_window_ok(timestamptz,timestamptz)', 'public.validate_rate_card(jsonb)', 'public.update_rate_card(jsonb)',
    'private.vetting_required()', 'private.crew_cleared(uuid)', 'private.vetting_json(uuid)', 'private.max_days_ahead()',
    'private.within_horizon(timestamptz)', 'private.horizon_check(timestamptz)'];
begin
  foreach f in array service_fns loop
    assert has_function_privilege('service_role', f, 'execute'), f || ' must be callable by the service role';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ' must not be callable by signed-in users';
    assert not has_function_privilege('anon', f, 'execute'), f || ' must not be callable by visitors';
    assert (select prosecdef and proconfig::text like '%search_path=%' from pg_proc where oid = f::regprocedure),
      f || ' must be security definer with a fixed search_path';
  end loop;
  foreach f in array client_fns loop
    assert has_function_privilege('authenticated', f, 'execute'), f || ' must be callable by signed-in users';
    assert not has_function_privilege('anon', f, 'execute'), f || ' must not be callable by visitors';
    assert (select prosecdef and proconfig::text like '%search_path=%' from pg_proc where oid = f::regprocedure),
      f || ' must be security definer with a fixed search_path';
  end loop;
  foreach f in array internal loop
    assert not has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute'),
      f || ' must not be callable by an API role';
  end loop;
  assert has_function_privilege('service_role', 'public.go_live(text)', 'execute'), 'go_live stays available to the service role';
  -- Nothing in public is executable through PUBLIC, and anon still has exactly one function.
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace
                 and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))
               order by 1);
  assert got = '{}', format('functions executable by PUBLIC: %s', got);
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute') order by 1);
  assert got = array['crew_invite_info(uuid)'], format('anon may execute only crew_invite_info, got %s', got);
  -- Nothing in private is executable by an API role.
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'private'::regnamespace
                 and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))
               order by 1);
  assert got = '{}', format('private functions open to an API role: %s', got);
  -- The table: RLS on, read-only for signed-in users, nothing for visitors.
  assert (select relrowsecurity from pg_class where oid = 'public.crew_vetting'::regclass), 'crew_vetting has RLS on';
  assert has_table_privilege('authenticated', 'public.crew_vetting', 'select')
     and not has_table_privilege('authenticated', 'public.crew_vetting', 'insert')
     and not has_table_privilege('authenticated', 'public.crew_vetting', 'update')
     and not has_table_privilege('authenticated', 'public.crew_vetting', 'delete')
     and not has_table_privilege('anon', 'public.crew_vetting', 'select'), 'crew_vetting allows no client writes';
  assert (select array_agg(policyname::text order by 1) = array['crew_vetting_owner_read'] and bool_and(cmd = 'SELECT')
          from pg_policies where schemaname = 'public' and tablename = 'crew_vetting'), 'one policy: the owner reads';
  assert not has_column_privilege('authenticated', 'public.app_settings', 'require_crew_vetting', 'update')
     and not has_column_privilege('authenticated', 'public.rate_card', 'max_days_ahead', 'update')
     and not has_column_privilege('authenticated', 'public.crew_invites', 'emailed_at', 'update'), 'new columns are not client-writable';
end $$;

-- A vetting row with a note, so the role checks below have something they must not see.
insert into crew_vetting (crew_id, id_checked, background_checked, insured, note, checked_by)
values ('22222222-2222-4222-8222-222222222222', true, true, false, 'SECRET: licence copy in the safe', '66666666-6666-4666-8666-666666666666');

set local role authenticated;
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  jordan uuid := '22222222-2222-4222-8222-222222222222';
  owner uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  dee uuid := '9d000000-0000-4000-8000-000000000002';
  j uuid := pg_temp.getu('j_demo'); b jsonb;
begin
  -- A customer: no vetting rows at all (so no note), but the badges of the cleaner on her job.
  perform pg_temp.as_user(cora);
  assert (select count(*) from public.crew_vetting) = 0, 'a customer reads no vetting rows';
  assert (select count(*) from public.crew_vetting where note is not null) = 0, 'a customer cannot read vetting notes';
  b := public.job_cleaner_badges(j);
  assert (select array_agg(k order by k) from jsonb_object_keys(b) k) = array['background_checked', 'checked_at', 'id_checked', 'insured'],
    'badges carry exactly four keys';
  assert (b ->> 'id_checked')::boolean and (b ->> 'background_checked')::boolean and not (b ->> 'insured')::boolean
     and (b ->> 'checked_at') is not null and b::text not like '%SECRET%', 'badges for the cleaner on her job, never the note';
  assert (select require_crew_vetting from public.app_settings where id = 1) = false, 'the client reads the switch';
  assert (select max_days_ahead from public.rate_card where id = 1) = 90, 'the client reads the horizon';
  -- Somebody else's job: nothing.
  perform pg_temp.as_user(dee);
  assert public.job_cleaner_badges(j) is null, 'another customer gets no badges';
  assert public.job_cleaner_badges(gen_random_uuid()) is null, 'an unknown job gives null, not an error';
  -- The cleaner: the badges on their job, but not the table (not even their own row).
  perform pg_temp.as_user(jordan);
  assert (select count(*) from public.crew_vetting) = 0, 'a cleaner reads no vetting rows, their own included';
  assert (public.job_cleaner_badges(j) ->> 'id_checked')::boolean, 'the assigned cleaner sees the badges';
  -- The owner reads everything.
  perform pg_temp.as_user(owner);
  assert (select note from public.crew_vetting where crew_id = jordan) like 'SECRET%', 'the owner reads the note';
  assert (public.job_cleaner_badges(j) ->> 'background_checked')::boolean;

  -- No direct writes, whoever asks.
  perform pg_temp.denied(format('insert into public.crew_vetting (crew_id, id_checked) values (%L, true)', jordan));
  perform pg_temp.denied('update public.crew_vetting set id_checked = false where true');
  perform pg_temp.denied('delete from public.crew_vetting where true');
  perform pg_temp.denied('update public.app_settings set require_crew_vetting = true where id = 1');
  perform pg_temp.denied('update public.rate_card set max_days_ahead = 365 where id = 1');
  perform pg_temp.denied('update public.crew_invites set emailed_at = now() where true');
  -- Service-only and internal functions.
  perform pg_temp.denied(format('select public.pay_clear_card(%L)', cora));
  perform pg_temp.denied(format('select public.invite_for_email(%L, gen_random_uuid())', owner));
  perform pg_temp.denied('select public.invite_mark_emailed(gen_random_uuid())');
  perform pg_temp.denied('select public.confirm_clean_checked(gen_random_uuid(), 1, 1, 1, ''one_time'', ''standard'', ''a'', 1, 1, 1, 1, 1, ''{}'', ''light'', now(), now(), null, ''[]'', null, ''4242'')');
  perform pg_temp.denied('select public.confirm_clean_window(gen_random_uuid(), 1, 1, 1, ''one_time'', ''standard'', ''a'', 1, 1, 1, 1, 1, ''{}'', ''light'', now(), now(), null, ''[]'', null, ''4242'')');
  perform pg_temp.denied('select public.reset_demo_payments()');
  perform pg_temp.denied('select public.go_live_payments(''x@example.invalid'')');
  perform pg_temp.denied('select public.go_live(''x@example.invalid'')');
  perform pg_temp.denied('select public.update_rate_card(''{"max_days_ahead": 365}'')');
  perform pg_temp.denied('select public.arrival_window_ok(now(), now())');
  perform pg_temp.denied('select private.vetting_required()');
  perform pg_temp.denied(format('select private.crew_cleared(%L)', jordan));
  perform pg_temp.denied(format('select private.vetting_json(%L)', jordan));
  perform pg_temp.denied('select private.max_days_ahead()');
  perform pg_temp.denied('select private.horizon_check(now())');
  -- The owner RPCs are callable but owner-checked (a customer and a cleaner both try).
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, true, true, null)', jordan), 'Owners only');
  perform pg_temp.fails('select public.owner_set_require_vetting(true)', 'Owners only');
  perform pg_temp.fails('select public.list_crew()', 'Owners only');
  perform pg_temp.fails('select public.save_rate_card(''{"max_days_ahead": 365}'', (select updated_at from public.rate_card where id = 1))', 'Owners only');
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, true, true, null)', jordan), 'Owners only');
  perform pg_temp.fails('select public.owner_set_require_vetting(false)', 'Owners only');
end $$;
reset role;
set local role anon;
do $$
begin
  perform pg_temp.denied('select * from public.crew_vetting');
  perform pg_temp.denied('select public.job_cleaner_badges(gen_random_uuid())');
  perform pg_temp.denied('select public.owner_set_require_vetting(true)');
  perform pg_temp.denied('select public.owner_set_crew_vetting(gen_random_uuid(), true, true, true, null)');
  perform pg_temp.denied('select public.pay_clear_card(gen_random_uuid())');
  perform pg_temp.denied('select public.invite_for_email(gen_random_uuid(), gen_random_uuid())');
  perform pg_temp.denied('select public.invite_mark_emailed(gen_random_uuid())');
  perform pg_temp.denied('select public.list_crew()');
end $$;
reset role;
do $$
begin
  assert (select not require_crew_vetting from app_settings where id = 1) and (select max_days_ahead = 90 from rate_card where id = 1)
     and (select count(*) = 1 and bool_and(id_checked and note like 'SECRET%') from crew_vetting), 'a refused call changed something';
  delete from crew_vetting where true;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Vetting: the checklist, the switch, the gate
-- ---------------------------------------------------------------------------
do $$
declare
  jordan uuid := '22222222-2222-4222-8222-222222222222';
  owner uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  dee uuid := '9d000000-0000-4000-8000-000000000002';
  kit uuid := '9d000000-0000-4000-8000-000000000003';
  lou uuid := '9d000000-0000-4000-8000-000000000004';
  j uuid := pg_temp.getu('j_demo'); j2 uuid; j3 uuid; v jsonb; crew jsonb; m jsonb; t0 timestamptz;
  c_gate constant text := 'Your ID and background checks need to be on file before you can take a clean. Please contact BrightClean.';
  c_assign constant text := 'This cleaner''s ID and background checks are not both on file yet';
begin
  perform pg_temp.as_user(owner);
  -- Saving the checklist.
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, true, false, null)', cora), 'Not a crew member');
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, true, false, null)', gen_random_uuid()), 'Not a crew member');
  perform pg_temp.fails('select public.owner_set_crew_vetting(null, true, true, false, null)', 'Not a crew member');
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, null, true, false, null)', kit), 'Choose yes or no for each check');
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, null, false, null)', kit), 'Choose yes or no for each check');
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, true, null, null)', kit), 'Choose yes or no for each check');
  perform pg_temp.fails(format('select public.owner_set_crew_vetting(%L, true, true, false, %L)', kit, repeat('x', 501)),
    'Keep the note to 500 characters or fewer');
  assert (select count(*) from crew_vetting) = 0, 'a refused save wrote nothing';
  v := public.owner_set_crew_vetting(kit, true, false, true, '  ' || repeat('n', 500) || '  ');
  assert (select array_agg(k order by k) from jsonb_object_keys(v) k)
         = array['background_checked', 'checked_at', 'cleared', 'id_checked', 'insured', 'note'], 'vetting shape';
  assert (v ->> 'id_checked')::boolean and not (v ->> 'background_checked')::boolean and (v ->> 'insured')::boolean
     and not (v ->> 'cleared')::boolean and char_length(v ->> 'note') = 500, 'ID alone is not cleared; the note is trimmed to its text';
  assert (select checked_by = owner and checked_at = now() and char_length(note) = 500 from crew_vetting where crew_id = kit),
    'who and when are recorded';
  -- Saving again replaces the whole checklist; a blank note clears it.
  v := public.owner_set_crew_vetting(kit, true, true, false, '   ');
  assert (v ->> 'cleared')::boolean and not (v ->> 'insured')::boolean and v -> 'note' = 'null'::jsonb;
  assert (select count(*) = 1 and bool_and(id_checked and background_checked and not insured and note is null) from crew_vetting);
  perform public.owner_set_crew_vetting(kit, true, true, false, 'Background check ref 4471');
  perform public.owner_set_crew_vetting(lou, false, true, true, null);

  crew := public.list_crew();
  select e into m from jsonb_array_elements(crew -> 'members') e where e ->> 'id' = kit::text;
  assert m -> 'vetting' ->> 'note' = 'Background check ref 4471' and (m -> 'vetting' ->> 'cleared')::boolean
     and (m -> 'vetting' ->> 'checked_at') is not null, 'the owner''s crew list carries the checklist and the note';
  select e into m from jsonb_array_elements(crew -> 'members') e where e ->> 'id' = lou::text;
  assert not (m -> 'vetting' ->> 'cleared')::boolean and (m -> 'vetting' ->> 'insured')::boolean
     and (m -> 'vetting' ->> 'background_checked')::boolean and not (m -> 'vetting' ->> 'id_checked')::boolean;
  select e into m from jsonb_array_elements(crew -> 'members') e where e ->> 'id' = jordan::text;
  assert not (m -> 'vetting' ->> 'cleared')::boolean and m -> 'vetting' -> 'checked_at' = 'null'::jsonb;

  -- The switch.
  perform pg_temp.fails('select public.owner_set_require_vetting(null)', 'Choose on or off');
  assert (select not require_crew_vetting from app_settings where id = 1);
  perform public.owner_set_require_vetting(true);
  perform public.owner_set_require_vetting(true);
  assert (select require_crew_vetting from app_settings where id = 1);
  assert (public.list_crew() -> 'require_vetting') = 'true'::jsonb;

  -- Switching it on takes nothing away: jordan (unchecked) keeps the clean he holds.
  assert (select status = 'accepted' and crew_id = jordan from jobs where id = j), 'the gate must not un-assign anybody';
  perform pg_temp.as_user(cora);
  j2 := pg_temp.book(cora, pg_temp.day(7));
  j3 := pg_temp.book(cora, pg_temp.day(8));

  -- Claiming: nothing on file, one of two checks, both.
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails(format('select public.accept_job(%L)', j2), c_gate, 'CS008');
  perform pg_temp.as_user(lou); -- background check and insurance, no ID
  perform pg_temp.fails(format('select public.accept_job(%L)', j2), c_gate, 'CS008');
  assert (select status = 'open' and crew_id is null from jobs where id = j2), 'a refused claim left the job open';
  perform pg_temp.as_user(cora); -- not a cleaner at all: the old answer, not the gate's
  perform pg_temp.fails(format('select public.accept_job(%L)', j2), 'Only crews can accept jobs');
  perform pg_temp.as_user(kit); -- both checks, no insurance: insurance is not part of the gate
  perform public.accept_job(j2);
  assert (select status = 'accepted' and crew_id = kit from jobs where id = j2), 'a cleared cleaner claims';
  perform pg_temp.fails(format('select public.accept_job(%L)', j2), 'This job was already taken');

  -- Assigning.
  perform pg_temp.as_user(owner);
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j3, lou), c_assign, 'CS008');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j3, jordan), c_assign, 'CS008');
  assert (select status = 'open' and crew_id is null from jobs where id = j3), 'a refused assignment left the job open';
  -- The answers that came before the gate still come first.
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j3, cora), 'Choose an active crew member');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', gen_random_uuid(), lou), 'Job not found');
  perform public.assign_job(j3, kit);
  assert (select status = 'accepted' and crew_id = kit from jobs where id = j3), 'a cleared cleaner is assigned';
  perform public.assign_job(j3, null); -- un-assigning is never refused
  assert (select status = 'open' and crew_id is null from jobs where id = j3);
  perform public.assign_job(j, null);  -- nor is taking a clean away from an unchecked cleaner
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j, jordan), c_assign, 'CS008');

  -- The customer sees kit's ticks on the clean kit holds, and never the note.
  perform pg_temp.as_user(cora);
  v := public.job_cleaner_badges(j2);
  assert v - 'checked_at' = '{"id_checked": true, "background_checked": true, "insured": false}'::jsonb and v::text not like '%4471%',
    'badges after the owner saved the checklist';
  assert public.job_cleaner_badges(j3) is null, 'nobody assigned, no badges';
  perform pg_temp.as_user(dee);
  assert public.job_cleaner_badges(j2) is null;
  perform pg_temp.as_user(lou);
  assert public.job_cleaner_badges(j2) is null, 'a cleaner who is not on the job gets nothing';

  -- Un-ticking a check stops new claims and keeps the clean already held.
  perform pg_temp.as_user(owner);
  perform public.owner_set_crew_vetting(kit, true, false, false, 'Background check expired');
  assert (select status = 'accepted' and crew_id = kit from jobs where id = j2);
  perform pg_temp.as_user(kit);
  perform pg_temp.fails(format('select public.accept_job(%L)', j3), c_gate, 'CS008');
  perform public.start_job(j2); -- the gate is on taking work, not on finishing it
  assert (select status = 'in_progress' from jobs where id = j2);
  perform pg_temp.as_user(cora);
  assert (public.job_cleaner_badges(j2) ->> 'background_checked')::boolean = false, 'badges follow the checklist';

  -- Switched off again: everybody claims as before.
  perform pg_temp.as_user(owner);
  perform public.owner_set_require_vetting(false);
  perform pg_temp.as_user(jordan);
  perform public.accept_job(j3);
  assert (select status = 'accepted' and crew_id = jordan from jobs where id = j3);
  perform public.release_job(j3);
  perform pg_temp.as_user(owner);
  perform public.assign_job(j3, lou);
  assert (select crew_id = lou from jobs where id = j3);

  -- A deleted cleaner takes the row along; a deleted owner does not.
  perform pg_temp.as_nobody();
  delete from auth.users where id = lou;
  assert (select count(*) from crew_vetting where crew_id = lou) = 0, 'vetting goes with the cleaner';
  assert (select count(*) from crew_vetting where crew_id = kit) = 1;
  perform pg_temp.put('j_kit', j2::text);
end $$;

-- ---------------------------------------------------------------------------
-- 4. Booking horizon: booking and rescheduling, the owner's setting
-- ---------------------------------------------------------------------------
do $$
declare
  jordan uuid := '22222222-2222-4222-8222-222222222222';
  owner uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  j uuid; j2 uuid; req uuid := gen_random_uuid(); n int; q jsonb; v_ver timestamptz;
begin
  assert private.within_horizon(pg_temp.day(90, '23:30')) and not private.within_horizon(pg_temp.day(91, '00:00')),
    'the horizon is whole Detroit days: today + 90 to the end of that day';
  assert private.within_horizon(null) and private.within_horizon('infinity'), 'a missing time is another rule''s to refuse';
  assert public.arrival_window_ok(pg_temp.day(90), pg_temp.day(90) + interval '3 hours')
     and not public.arrival_window_ok(pg_temp.day(91, '00:30'), pg_temp.day(91, '00:30') + interval '3 hours'),
    'arrival_window_ok holds the horizon too';

  -- Booking (the demo's confirm_clean).
  perform pg_temp.as_user(cora);
  select count(*) into n from jobs where customer_id = cora;
  perform pg_temp.fails(format('select pg_temp.book(%L, %L)', cora, pg_temp.day(91, '00:30')), 'Pick a date within the next 90 days', 'CS009');
  perform pg_temp.fails(format('select pg_temp.book(%L, %L)', cora, pg_temp.day(200)), 'Pick a date within the next 90 days', 'CS009');
  assert (select count(*) from jobs where customer_id = cora) = n, 'a refused booking wrote nothing';
  j := pg_temp.book(cora, pg_temp.day(90, '20:00'), req);
  assert (select scheduled_window = pg_temp.day(90, '20:00') from jobs where id = j), 'the last day is bookable all day';
  -- The answers that come before the window check are what they were.
  perform pg_temp.fails(format('select public.confirm_clean(null, 1, 1, 48, ''one_time'', ''standard'', ''x'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', %L, %L, null, ''[]'')',
    pg_temp.day(200), pg_temp.day(200) + interval '3 hours'), 'Missing checkout reference');
  perform pg_temp.fails(format('select pg_temp.book(%L, ''infinity'')', cora), 'Choose a new arrival window');
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails(format('select public.confirm_clean(gen_random_uuid(), 1, 1, 48, ''one_time'', ''standard'', ''x'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', %L, %L, null, ''[]'')',
    pg_temp.day(200), pg_temp.day(200) + interval '3 hours'), 'Only customers can book');

  -- The owner's setting, through the existing rate RPC.
  perform pg_temp.as_user(owner);
  perform pg_temp.fails('select public.save_rate_card(''{"max_days_ahead": 13}'', (select updated_at from public.rate_card where id = 1))',
    'Rate card: max_days_ahead must be between 14 and 365');
  perform pg_temp.fails('select public.save_rate_card(''{"max_days_ahead": 366}'', (select updated_at from public.rate_card where id = 1))',
    'Rate card: max_days_ahead must be between 14 and 365');
  perform pg_temp.fails('select public.save_rate_card(''{"max_days_ahead": 30.5}'', (select updated_at from public.rate_card where id = 1))',
    'Rate card: max_days_ahead must be a whole number');
  perform pg_temp.fails('select public.save_rate_card(''{"max_days_ahead": "soon"}'', (select updated_at from public.rate_card where id = 1))',
    'Rate card: max_days_ahead must be a number');
  perform pg_temp.fails('select public.save_rate_card(''{"max_days_ahead": 30}'', now() - interval ''1 day'')',
    'Rates changed in another session. Review the latest rates before saving.', 'CS003');
  begin
    update rate_card set max_days_ahead = 5 where id = 1;
    raise exception 'the table accepted a 5-day horizon';
  exception when check_violation then null;
  end;
  assert (select max_days_ahead = 90 from rate_card where id = 1);
  perform public.save_rate_card('{"deep_base": 451}', (select updated_at from rate_card where id = 1));
  assert (select max_days_ahead = 90 and deep_base = 451 from rate_card where id = 1), 'saving other rates leaves the horizon alone';
  perform public.save_rate_card('{"max_days_ahead": 365, "deep_base": 450}', (select updated_at from rate_card where id = 1));
  assert (select max_days_ahead = 365 from rate_card where id = 1), 'the upper edge is accepted';
  perform public.save_rate_card('{"max_days_ahead": 14}', (select updated_at from rate_card where id = 1));
  assert (select max_days_ahead = 14 from rate_card where id = 1), 'the lower edge is accepted';
  perform public.save_rate_card('{"max_days_ahead": 30}', (select updated_at from rate_card where id = 1));
  assert (select max_days_ahead = 30 and deep_base = 450 and updated_by = owner from rate_card where id = 1), 'the owner sets the horizon and nothing else';

  -- The new number is what the customer is told and held to, at once.
  perform pg_temp.as_user(cora);
  assert (public.quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, pg_temp.day(6), null) ->> 'max_days_ahead')::int = 30;
  perform pg_temp.fails(format('select pg_temp.book(%L, %L)', cora, pg_temp.day(31, '00:30')), 'Pick a date within the next 30 days', 'CS009');
  j2 := pg_temp.book(cora, pg_temp.day(30));
  -- A retried checkout that already booked (day 90, made under the old setting) answers as before.
  assert pg_temp.book(cora, pg_temp.day(90, '20:00'), req) = j, 'a replayed request id returns its booking';

  -- Rescheduling: the customer and the owner alike.
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, pg_temp.day(31, '00:30'), pg_temp.day(31, '03:30')),
    'Pick a date within the next 30 days', 'CS009');
  perform public.reschedule_job(j2, pg_temp.day(29), pg_temp.day(29) + interval '3 hours');
  perform pg_temp.as_user(owner);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, pg_temp.day(31, '00:30'), pg_temp.day(31, '03:30')),
    'Pick a date within the next 30 days', 'CS009');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, pg_temp.day(120), pg_temp.day(120) + interval '3 hours'),
    'Pick a date within the next 30 days', 'CS009');
  assert (select scheduled_window = pg_temp.day(29) from jobs where id = j2), 'a refused move changed nothing';
  perform public.reschedule_job(j2, pg_temp.day(30, '20:00'), pg_temp.day(30, '23:00'));
  assert (select scheduled_window = pg_temp.day(30, '20:00') from jobs where id = j2), 'the owner moves a clean to the last day';
  -- The other reschedule answers are unchanged.
  perform pg_temp.fails(format('select public.reschedule_job(%L, ''infinity'', ''infinity'')', j2), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, pg_temp.day(20), pg_temp.day(20) + interval '9 hours'), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', gen_random_uuid(), pg_temp.day(200), pg_temp.day(200)), 'Not your job');
  -- A clean booked further out under the old setting is not touched by a shorter horizon.
  assert (select status = 'open' and scheduled_window = pg_temp.day(90, '20:00') from jobs where id = j);

  perform public.save_rate_card('{"max_days_ahead": 90}', (select updated_at from rate_card where id = 1));
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 5. Invite emails
-- ---------------------------------------------------------------------------
do $$
declare
  owner uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  kit uuid := '9d000000-0000-4000-8000-000000000003';
  inv jsonb; inv2 jsonb; r jsonb; e jsonb; i int; v_id uuid; t0 timestamptz;
begin
  perform pg_temp.as_user(owner);
  inv := public.invite_crew('New.Hire@Example.invalid', 'Nia Hire');
  assert (select array_agg(k order by k) from jsonb_object_keys(inv) k) = array['email', 'expires_at', 'id', 'token'],
    'invite_crew still returns the link once';
  v_id := (inv ->> 'id')::uuid;
  assert (select emailed_at is null and email_count = 0 from crew_invites where id = v_id);

  -- The route (service role, no signed-in user) asks what to send.
  perform pg_temp.as_nobody();
  r := public.invite_for_email(owner, v_id);
  assert (select array_agg(k order by k) from jsonb_object_keys(r) k)
         = array['email', 'emailed_at', 'expires_at', 'full_name', 'invite_id', 'invited_by_name', 'token'], 'invite_for_email shape';
  assert r ->> 'email' = 'new.hire@example.invalid' and r ->> 'full_name' = 'Nia Hire' and r ->> 'token' = inv ->> 'token'
     and r ->> 'invite_id' = v_id::text and r -> 'emailed_at' = 'null'::jsonb
     and r ->> 'invited_by_name' = (select full_name from profiles where id = owner), 'what the email needs';
  assert (select emailed_at is null and email_count = 0 from crew_invites where id = v_id), 'asking does not count as sending';
  -- Only for an owner, only for an open invite.
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', cora, v_id), 'Owners only');
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', kit, v_id), 'Owners only');
  perform pg_temp.fails(format('select public.invite_for_email(null, %L)', v_id), 'Owners only');
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', owner, gen_random_uuid()), 'Invite not found');
  perform pg_temp.fails(format('select public.invite_for_email(%L, null)', owner), 'Invite not found');
  perform pg_temp.fails('select public.invite_mark_emailed(gen_random_uuid())', 'Invite not found');
  perform pg_temp.fails('select public.invite_mark_emailed(null)', 'Invite not found');

  -- Sent.
  perform public.invite_mark_emailed(v_id);
  assert (select emailed_at = now() and email_count = 1 from crew_invites where id = v_id), 'the send is recorded';
  assert (public.invite_for_email(owner, v_id) ->> 'emailed_at') is not null;
  perform pg_temp.as_user(owner);
  select x into e from jsonb_array_elements(public.list_crew() -> 'invites') x where x ->> 'id' = v_id::text;
  assert (e ->> 'emailed_at') is not null and not e ? 'token', 'the owner''s list shows it was emailed (and still no token)';
  perform pg_temp.as_nobody();

  -- At most five emails per invite.
  for i in 2..5 loop
    perform public.invite_for_email(owner, v_id);
    perform public.invite_mark_emailed(v_id);
  end loop;
  assert (select email_count = 5 from crew_invites where id = v_id);
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', owner, v_id), 'This invite has already been emailed 5 times.', 'CS011');

  -- Re-inviting the same address is a new invite: not emailed yet, old link dead.
  perform pg_temp.as_user(owner);
  inv2 := public.invite_crew('new.hire@example.invalid', 'Nia Hire');
  perform pg_temp.as_nobody();
  assert inv2 ->> 'id' <> inv ->> 'id' and (public.invite_for_email(owner, (inv2 ->> 'id')::uuid) -> 'emailed_at') = 'null'::jsonb;
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', owner, v_id), 'Invite not found'); -- revoked
  perform pg_temp.fails(format('select public.invite_mark_emailed(%L)', v_id), 'Invite not found');
  assert (select email_count = 5 from crew_invites where id = v_id), 'a revoked invite is not marked';
  -- Expired.
  update crew_invites set expires_at = now() - interval '1 minute' where id = (inv2 ->> 'id')::uuid;
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', owner, inv2 ->> 'id'), 'Invite not found');
  update crew_invites set expires_at = now() + interval '14 days' where id = (inv2 ->> 'id')::uuid;
  -- Accepted.
  insert into crew_invites (email, invited_by, accepted_by, accepted_at) values ('kit@example.invalid', owner, kit, now()) returning id into v_id;
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', owner, v_id), 'Invite not found');
  perform pg_temp.fails(format('select public.invite_mark_emailed(%L)', v_id), 'Invite not found');

  -- Twenty invites emailed by one owner in an hour is the limit; older ones do not count.
  insert into crew_invites (email, invited_by, emailed_at, email_count)
  select 'bulk' || g || '@example.invalid', owner, now() - interval '59 minutes', 1 from generate_series(1, 18) g;
  -- (18 here + the first invite above, emailed and since replaced: a revoked invite's emails still count.)
  assert (select count(*) from crew_invites where invited_by = owner and emailed_at > now() - interval '1 hour') = 19;
  r := public.invite_for_email(owner, (inv2 ->> 'id')::uuid);
  assert r ->> 'token' = inv2 ->> 'token', '19 in the last hour: the 20th may go';
  insert into crew_invites (email, invited_by, emailed_at, email_count)
  values ('bulk20@example.invalid', owner, now() - interval '5 minutes', 1);
  perform pg_temp.fails(format('select public.invite_for_email(%L, %L)', owner, inv2 ->> 'id'), 'Too many invite emails. Try again in an hour.', 'CS011');
  update crew_invites set emailed_at = now() - interval '61 minutes' where email = 'bulk20@example.invalid';
  assert (public.invite_for_email(owner, (inv2 ->> 'id')::uuid) ->> 'email') = 'new.hire@example.invalid', 'the limit is a rolling hour';
  -- The invite itself still works for the person invited (nothing about accepting changed).
  assert (public.crew_invite_info((inv2 ->> 'token')::uuid) ->> 'valid')::boolean;
  delete from crew_invites where email like 'bulk%';
end $$;

-- ---------------------------------------------------------------------------
-- 6. reset_demo puts the switch back; go_live starts clean
-- ---------------------------------------------------------------------------
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  owner uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  kit uuid := '9d000000-0000-4000-8000-000000000003';
  boss uuid := '9d000000-0000-4000-8000-000000000005';
begin
  perform pg_temp.as_user(owner);
  perform public.owner_set_require_vetting(true);
  perform public.owner_set_crew_vetting('22222222-2222-4222-8222-222222222222', true, true, true, 'demo try-out');
  assert (select count(*) from crew_vetting) = 2;
  -- Somebody who is not a demo account cannot reset (and nothing is cleared for them).
  perform pg_temp.as_user(cora);
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');
  assert (select require_crew_vetting from app_settings where id = 1) and (select count(*) from crew_vetting) = 2;
  perform pg_temp.as_user(alex);
  perform public.reset_demo();
  assert (select not require_crew_vetting from app_settings where id = 1) and (select count(*) from crew_vetting) = 0,
    'reset_demo switches the gate off and forgets the try-out checklists';
  assert (select count(*) from private.stripe_customers) = 0, 'the payment clean-up of reset_demo still runs';

  -- Demo-era settings on the way to a live database.
  perform pg_temp.as_user(owner);
  perform public.owner_set_require_vetting(true);
  perform public.owner_set_crew_vetting(kit, true, true, true, 'from the demo days');
  perform public.save_rate_card('{"max_days_ahead": 200}', (select updated_at from rate_card where id = 1));
  perform pg_temp.as_nobody();
  perform public.go_live('boss20@example.invalid');
  assert (select live and not require_crew_vetting and payments_mode = 'simulated' from app_settings where id = 1)
     and (select count(*) from crew_vetting) = 0 and (select max_days_ahead = 90 from rate_card where id = 1),
    'the first go_live: gate off, nobody vetted, default horizon';
  assert (select role = 'owner' from profiles where id = boss), 'go_live itself still ran';
  perform pg_temp.as_user(boss);
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');

  -- A second go_live on the live database changes none of it.
  perform pg_temp.as_nobody();
  update profiles set role = 'crew', crew_active = true where id = kit;
  perform pg_temp.as_user(boss);
  perform public.owner_set_require_vetting(true);
  perform public.owner_set_crew_vetting(kit, true, true, false, 'checked for real');
  perform public.save_rate_card('{"max_days_ahead": 60}', (select updated_at from rate_card where id = 1));
  perform pg_temp.as_nobody();
  perform public.go_live('boss20@example.invalid');
  assert (select require_crew_vetting from app_settings where id = 1) and (select count(*) = 1 and bool_and(note = 'checked for real') from crew_vetting)
     and (select max_days_ahead = 60 from rate_card where id = 1), 'a repeated go_live wiped live vetting or the horizon';
  perform private.set_payments_mode('stripe');
  delete from notifications where true;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Card mode: the horizon at paid checkout
-- ---------------------------------------------------------------------------
do $$
declare
  boss uuid := '9d000000-0000-4000-8000-000000000005';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  req uuid := gen_random_uuid(); req2 uuid := gen_random_uuid(); r jsonb; f jsonb; p jsonb; n int;
begin
  perform pg_temp.as_nobody();
  select count(*) into n from jobs;
  -- prepare refuses a date beyond the horizon (60 here) exactly as confirm_clean does.
  p := pg_temp.payload(cora, pg_temp.day(61, '00:30'));
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, %L, %L)', cora, req, p), 'Pick a date within the next 60 days', 'CS009');
  assert (select count(*) from checkout_sessions where id = req) = 0 and (select count(*) from jobs) = n, 'a refused prepare leaves nothing';
  -- The same request id with a date inside it goes through.
  p := pg_temp.payload(cora, pg_temp.day(60));
  r := public.pay_prepare_checkout(cora, req, p);
  assert r ->> 'status' = 'open' and (r ->> 'deposit_cents')::int > 0;
  assert current_setting('request.jwt.claims', true) = '', 'prepare put the caller''s claims back';
  perform public.pay_attach_checkout_intent(req, cora, 'pi_h1', 'cus_cora');
  f := public.pay_finalize_checkout(req, 'pi_h1', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f ->> 'status' = 'booked', 'a paid checkout on the last day books';
  assert (select scheduled_window = pg_temp.day(60) and payments_mode = 'stripe' from jobs where id = (f ->> 'job_id')::uuid);
  perform pg_temp.put('j_card', f ->> 'job_id');

  -- The owner shortens the horizon between paying and booking: not booked, refund queued.
  p := pg_temp.payload(cora, pg_temp.day(59));
  r := public.pay_prepare_checkout(cora, req2, p);
  perform public.pay_attach_checkout_intent(req2, cora, 'pi_h2', 'cus_cora');
  perform pg_temp.as_user(boss);
  perform public.save_rate_card('{"max_days_ahead": 30}', (select updated_at from rate_card where id = 1));
  perform pg_temp.as_nobody();
  f := public.pay_finalize_checkout(req2, 'pi_h2', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f ->> 'status' = 'quote_changed' and f ->> 'reason' = 'Pick a date within the next 30 days' and f -> 'job_id' = 'null'::jsonb
     and (f ->> 'refund_task_id') is not null, format('a paid checkout beyond the new horizon is refunded, not booked: %s', f);
  assert (select count(*) = 1 and bool_and(kind = 'refund' and status = 'queued' and stripe_intent_id = 'pi_h2'
                                           and amount = (r ->> 'deposit')::numeric)
          from payment_tasks where id = (f ->> 'refund_task_id')::uuid), 'the refund of exactly what was paid';
  -- Tidy: the refund is sent, the horizon goes back.
  perform public.pay_claim_payment_tasks(20);
  perform public.pay_complete_payment_task((f ->> 'refund_task_id')::uuid, true, 're_h2', null, false);
  perform pg_temp.as_user(boss);
  perform public.save_rate_card('{"max_days_ahead": 90}', (select updated_at from rate_card where id = 1));
  perform public.owner_set_require_vetting(false);
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 8. Card removal
-- ---------------------------------------------------------------------------
do $$
declare
  boss uuid := '9d000000-0000-4000-8000-000000000005';
  cora uuid := '9d000000-0000-4000-8000-000000000001';
  dee uuid := '9d000000-0000-4000-8000-000000000002';
  kit uuid := '9d000000-0000-4000-8000-000000000003';
  pia uuid := '9d000000-0000-4000-8000-000000000006';
  ravi uuid := '9d000000-0000-4000-8000-000000000007';
  j uuid := pg_temp.getu('j_card'); jr uuid; r jsonb; t uuid; c jsonb; s uuid := gen_random_uuid();
  c_busy constant text := 'A payment is in progress. You can remove your card once it has finished.';
  c_check constant text := 'We are checking a payment made with this card. You can remove it once that is settled.';
  c_job constant text := 'You have a clean booked. You can remove your card once it is finished and paid.';
  c_owed constant text := 'You have a payment outstanding. You can remove your card once it is paid.';
  c_plan constant text := 'Pause your plan before removing your card.';
  c_open constant text := 'A payment is in progress. Try again in a few minutes.';
  s2 uuid := gen_random_uuid();
begin
  perform pg_temp.as_nobody();
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', gen_random_uuid()), 'Account not found');
  perform pg_temp.fails('select public.pay_clear_card(null)', 'Account not found');

  -- Nothing on file: a no-op that says so.
  r := public.pay_clear_card(dee);
  assert r = '{"stripe_customer_id": null, "cleared": false, "card_brand": null, "card_last4": null}'::jsonb, format('no card: %s', r);

  -- Cora paid a deposit by card (section 7): a clean is booked.
  assert (select card_last4 = '4242' and card_brand = 'visa' and card_consent_at is not null from profiles where id = cora);
  assert (select status = 'open' and payments_mode = 'stripe' and deposit_status = 'paid' from jobs where id = j);
  -- (The simulated cleans she booked while this was a demo are still open and do not matter;
  -- the refund sent in section 7 is done and does not matter either.)
  assert exists (select 1 from jobs where customer_id = cora and payments_mode = 'simulated' and status in ('open', 'accepted', 'in_progress'));
  assert exists (select 1 from payment_tasks where customer_id = cora and status = 'done');
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_job, 'CS010');
  update jobs set status = 'accepted', crew_id = kit, accepted_at = now() where id = j;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_job, 'CS010');
  update jobs set status = 'in_progress', started_at = now() where id = j;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_job, 'CS010');
  update jobs set status = 'pending_review', submitted_at = now(), auto_approve_at = now() + interval '2 hours' where id = j;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_job, 'CS010');

  -- Approved: the balance is queued, then with Stripe.
  perform pg_temp.as_user(cora);
  perform public.review_job(j, true);
  perform pg_temp.as_nobody();
  assert (select status = 'completed' and balance_status = 'due' from jobs where id = j);
  select id into t from payment_tasks where job_id = j and kind = 'balance';
  assert (select status = 'queued' from payment_tasks where id = t);
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_busy, 'CS010');
  select x into c from public.pay_claim_payment_tasks(20) x where x ->> 'task_id' = t::text;
  assert (select status = 'processing' from payment_tasks where id = t);
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_busy, 'CS010');
  -- Nobody heard back: parked, a person is checking Stripe.
  update payment_tasks set attempt_started_at = now() - interval '24 hours', claimed_at = now() - interval '24 hours' where id = t;
  perform private.park_unknown_tasks();
  assert (select status = 'failed' and outcome_unknown from payment_tasks where id = t);
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_check, 'CS010');
  -- The owner finds no charge in Stripe: a new attempt, which the card declines for good.
  perform pg_temp.as_user(boss);
  perform public.owner_resolve_unknown_payment(j, false);
  perform pg_temp.as_nobody();
  select id into t from payment_tasks where job_id = j and kind = 'balance' and status = 'queued';
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_busy, 'CS010');
  perform public.pay_claim_payment_tasks(20);
  perform public.pay_complete_payment_task(t, false, null, 'Your card was declined.', false);
  assert (select status = 'failed' and not outcome_unknown from payment_tasks where id = t)
     and (select balance_status = 'failed' from jobs where id = j);
  -- Nothing is in flight any more, but the clean is not paid.
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_owed, 'CS010');
  assert (select card_last4 = '4242' and card_consent_at is not null from profiles where id = cora), 'a refusal clears nothing';

  -- Paid (offline here): now the card can go.
  perform pg_temp.as_user(boss);
  perform public.owner_mark_paid_offline(j, 'cash at the door');
  perform pg_temp.as_nobody();
  assert (select balance_status = 'paid' from jobs where id = j);
  r := public.pay_clear_card(cora);
  assert r = '{"stripe_customer_id": "cus_cora", "cleared": true, "card_brand": "visa", "card_last4": "4242"}'::jsonb, format('cleared: %s', r);
  assert (select card_brand is null and card_last4 is null and card_consent_at is null from profiles where id = cora), 'the card and the consent are gone';
  assert (select customer_id = 'cus_cora' from private.stripe_customers where user_id = cora), 'the Stripe customer is kept';
  assert (public.pay_customer(cora) ->> 'stripe_customer_id') = 'cus_cora' and (public.pay_customer(cora) -> 'card_last4') = 'null'::jsonb;
  -- Again (the route died before detaching): the same answer minus the card.
  r := public.pay_clear_card(cora);
  assert r = '{"stripe_customer_id": "cus_cora", "cleared": false, "card_brand": null, "card_last4": null}'::jsonb, format('repeat: %s', r);
  assert (select count(*) from payments where job_id = j and status = 'succeeded') = 2, 'removing a card touches no payment';

  -- A5. Booking again afterwards: a new card, then the card on file. Checkout does not care
  -- which; it sees an intent, an amount and the card's brand and last four.
  jr := pg_temp.checkout(cora, pg_temp.day(10), 'pi_new_card', '1881');
  assert (select card_last4 = '1881' and card_consent_at is not null from profiles where id = cora), 'a new card is saved at checkout';
  update jobs set status = 'cancelled' where id = jr;
  delete from payment_tasks where job_id = jr;
  r := public.pay_prepare_checkout(cora, s, pg_temp.payload(cora, pg_temp.day(11)));
  assert r ->> 'stripe_customer_id' = 'cus_cora' and r ->> 'intent_type' = 'payment', 'prepare hands back the customer the saved card belongs to';
  perform public.pay_attach_checkout_intent(s, cora, 'pi_saved_card', 'cus_cora');
  perform public.pay_mark_checkout_paid(s, 'pi_saved_card', (r ->> 'deposit_cents')::int, 'visa', '1881');
  -- Money taken, not booked yet: the card stays.
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_busy, 'CS010');
  r := public.pay_finalize_checkout(s, 'pi_saved_card', (r ->> 'deposit_cents')::int, 'visa', '1881');
  assert r ->> 'status' = 'booked', 'paying with the card on file books';
  assert (select card_last4 = '1881' and card_brand = 'visa' and card_consent_at = now() from profiles where id = cora), 'card on file unchanged, consent renewed';
  assert (select count(*) = 1 and bool_and(status = 'succeeded' and stripe_payment_intent_id = 'pi_saved_card' and method_label = 'Visa •••• 1881')
          from payments where job_id = (r ->> 'job_id')::uuid), 'the deposit paid with the saved card';
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', cora), c_job, 'CS010');

  -- A waiting refund blocks too (it is a payment in progress), a finished or cancelled task does not.
  perform public.pay_set_customer(ravi, 'cus_ravi');
  perform public.pay_set_card(ravi, 'mastercard', '5454', true);
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (ravi, 'refund', 5, 'pi_ravi_refund') returning id into t;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', ravi), c_busy, 'CS010');
  update payment_tasks set status = 'cancelled' where id = t;
  -- A simulated clean in progress is not a reason either.
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end, address, lat, lng, sqft, bedrooms, bathrooms, flooring, condition, payments_mode)
  values (ravi, 'open', 'one_time', 'standard', pg_temp.day(3), pg_temp.day(3) + interval '3 hours', '1 Opal Way, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', 'simulated');
  -- A visit deposit that is still due on a card-mode clean is.
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end, address, lat, lng, sqft, bedrooms, bathrooms, flooring, condition, payments_mode, deposit_status)
  values (ravi, 'cancelled', 'one_time', 'standard', pg_temp.day(3), pg_temp.day(3) + interval '3 hours', '1 Opal Way, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', 'stripe', 'checking')
  returning id into jr;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', ravi), c_owed, 'CS010');
  -- Due or failed on a cancelled clean is not (nothing is owed there, 20261203000021); the card
  -- goes, and is put back for what follows.
  update jobs set deposit_status = 'due' where id = jr;
  assert (public.pay_clear_card(ravi) ->> 'cleared')::boolean, 'a cancelled clean with a deposit due must not hold the card';
  perform public.pay_set_card(ravi, 'mastercard', '5454', true);
  update jobs set deposit_status = 'failed' where id = jr;
  assert (public.pay_clear_card(ravi) ->> 'cleared')::boolean, 'a cancelled clean with a failed deposit must not hold the card';
  perform public.pay_set_card(ravi, 'mastercard', '5454', true);
  update jobs set deposit_status = 'paid', balance_status = 'paid' where id = jr;
  -- Other people's money is no reason: Dee has a refund waiting, a charge nobody heard back
  -- from, a checkout paid and not booked, and a deposit still owed.
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (dee, 'refund', 5, 'pi_dee_refund');
  insert into payment_tasks (customer_id, kind, amount, status, outcome_unknown) values (dee, 'balance', 7, 'failed', true);
  insert into checkout_sessions (id, customer_id, payload, status, stripe_payment_intent_id, paid_at, paid_amount_cents)
  values (gen_random_uuid(), dee, '{}', 'paid', 'pi_dee_paid', now(), 4500);
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end, address, lat, lng, sqft, bedrooms, bathrooms, flooring, condition, payments_mode, deposit_status)
  values (dee, 'cancelled', 'one_time', 'standard', pg_temp.day(3), pg_temp.day(3) + interval '3 hours', '2 Opal Way, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', 'stripe', 'failed');
  insert into checkout_sessions (id, customer_id, payload, stripe_payment_intent_id) values (gen_random_uuid(), dee, '{}', 'pi_dee_open');
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', dee), c_busy, 'CS010');
  r := public.pay_clear_card(ravi);
  assert r = '{"stripe_customer_id": "cus_ravi", "cleared": true, "card_brand": "mastercard", "card_last4": "5454"}'::jsonb, format('ravi: %s', r);
  -- Somebody else's unpaid clean or waiting payment is nobody else's problem.
  assert exists (select 1 from jobs where customer_id = cora and payments_mode = 'stripe' and status = 'open');
  assert (select card_last4 = '1881' from profiles where id = cora), 'only the named account is cleared';

  -- A plan: pause it first.
  perform public.pay_set_customer(pia, 'cus_pia');
  perform public.pay_set_card(pia, 'visa', '4242', true);
  update profiles set subscription_status = 'active', subscription_plan = 'essential', visit_weekday = 2, visit_window = 'morning' where id = pia;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', pia), c_plan, 'CS010');
  assert (select card_last4 = '4242' from profiles where id = pia);
  perform pg_temp.as_user(pia);
  perform public.set_visit_preference(2::smallint, 'morning', true);
  perform pg_temp.as_nobody();
  r := public.pay_clear_card(pia);
  assert (r ->> 'cleared')::boolean and r ->> 'stripe_customer_id' = 'cus_pia';
  assert (select card_last4 is null and card_consent_at is null and subscription_status = 'active' and recurring_paused from profiles where id = pia),
    'a paused plan stays a plan; the card is gone';
  -- With no consent on file the paused plan's visits could not be charged anyway, and resuming
  -- it books nothing until a card is back (20261201000019).
  perform pg_temp.as_user(pia);
  perform public.set_visit_preference(2::smallint, 'morning', false);
  perform pg_temp.as_nobody();
  assert (select count(*) from jobs where customer_id = pia) = 0;

  -- A checkout that is open with an intent attached may be being paid in another tab right
  -- now: the card stays until it is booked, abandoned (no intent) or expired.
  perform public.pay_set_card(pia, 'visa', '4242', true);
  perform pg_temp.as_user(pia);
  perform public.set_visit_preference(2::smallint, 'morning', true);
  perform pg_temp.as_nobody();
  insert into checkout_sessions (id, customer_id, payload, stripe_payment_intent_id) values (s2, pia, '{}', 'pi_pia_open');
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', pia), c_open, 'CS010');
  update checkout_sessions set stripe_payment_intent_id = 'seti_pia_open' where id = s2; -- a zero-deposit checkout
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', pia), c_open, 'CS010');
  assert (select card_last4 = '4242' and card_consent_at is not null from profiles where id = pia), 'a refusal clears nothing';
  -- Open, no intent yet: nothing can be paid on it.
  update checkout_sessions set stripe_payment_intent_id = null where id = s2;
  assert (public.pay_clear_card(pia) ->> 'cleared')::boolean, 'an open checkout without an intent does not hold the card';
  -- Intent attached but the session expired.
  perform public.pay_set_card(pia, 'visa', '4242', true);
  update checkout_sessions set stripe_payment_intent_id = 'pi_pia_open', expires_at = now() + interval '1 minute' where id = s2;
  perform pg_temp.fails(format('select public.pay_clear_card(%L)', pia), c_open, 'CS010');
  update checkout_sessions set expires_at = now() where id = s2;
  assert (public.pay_clear_card(pia) ->> 'cleared')::boolean, 'an expired checkout does not hold the card';
  -- A closed (failed) session with its intent does not either.
  perform public.pay_set_card(pia, 'visa', '4242', true);
  update checkout_sessions set status = 'failed', expires_at = now() + interval '1 hour' where id = s2;
  assert (public.pay_clear_card(pia) ->> 'cleared')::boolean, 'a closed checkout does not hold the card';
end $$;

rollback;
