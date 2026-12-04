-- Pilot foundation (migration 20261129000015): sign-up roles, profile privacy, crew invites,
-- crew deactivation, entry notes, private photos, service area, function privileges, go_live.
-- Run against a migrated disposable Supabase *demo* database with psql -v ON_ERROR_STOP=1.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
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

-- ---------------------------------------------------------------------------
-- Fixtures (as the database owner)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('90000000-0000-4000-8000-000000000001', 'meta-crew@example.invalid', now(),
     '{"role":"crew","full_name":"  Casey Crew  ","phone":" 734-555-0101 "}'),
  ('90000000-0000-4000-8000-000000000002', 'meta-owner@example.invalid', now(), '{"role":"owner"}'),
  ('90000000-0000-4000-8000-000000000003', 'Invitee@Example.invalid', now(), '{"full_name":"Ina Vite"}'),
  ('90000000-0000-4000-8000-000000000004', 'wrong@example.invalid', now(), '{}'),
  ('90000000-0000-4000-8000-000000000005', 'pending@example.invalid', null, '{}'),
  ('90000000-0000-4000-8000-000000000006', 'expired@example.invalid', now(), '{}'),
  ('90000000-0000-4000-8000-000000000007', 'revoked@example.invalid', now(), '{}'),
  ('90000000-0000-4000-8000-000000000008', 'Boss@Example.invalid', now(), '{"full_name":"Real Owner"}'),
  ('90000000-0000-4000-8000-000000000009', 'other@example.invalid', now(), '{}'),
  ('90000000-0000-4000-8000-00000000000a', 'unconfirmed-boss@example.invalid', null, '{}');

-- A real (non-demo) customer's finished business must survive go_live.
insert into jobs (customer_id, address, booking_type, service_tier, scheduled_window, status)
values ('90000000-0000-4000-8000-000000000009', 'Somewhere real', 'one_time', 'standard', now(), 'cancelled');

-- Invites written directly, to reach states invite_crew() cannot produce.
insert into crew_invites (email, token, created_at, expires_at) values
  ('expired@example.invalid', 'e0000000-0000-4000-8000-000000000001', now() - interval '15 days', now() - interval '1 minute'),
  ('owner@clearsweep.demo', 'e0000000-0000-4000-8000-000000000002', now(), now() + interval '14 days'),
  ('customer@clearsweep.demo', 'e0000000-0000-4000-8000-000000000003', now(), now() + interval '14 days'),
  ('pending@example.invalid', 'e0000000-0000-4000-8000-000000000004', now(), now() + interval '14 days');

-- Quotes below assume the seeded Ypsilanti hub is the only active one.
update hubs set active = false where id <> 'bbbbbbbb-0000-4000-8000-000000000001';

-- Stored objects: two that a booking will reference, one nothing references.
insert into storage.objects (bucket_id, name) values
  ('job-photos', '77777777-7777-4777-8777-777777777777/rooms/a.jpg'),
  ('job-photos', '77777777-7777-4777-8777-777777777777/rooms/b.jpg'),
  ('job-photos', '77777777-7777-4777-8777-777777777777/rooms/private.jpg'),
  ('job-photos', '22222222-2222-4222-8222-222222222222/after/1.jpg'),
  ('job-photos', '22222222-2222-4222-8222-222222222222/after/2.jpg');

do $$
begin
  -- Sign-up metadata never chooses the role.
  assert (select role = 'customer' and crew_active and full_name = 'Casey Crew' and phone = '734-555-0101'
          from profiles where id = '90000000-0000-4000-8000-000000000001'), 'metadata role crew must still sign up as a customer';
  assert (select role = 'customer' and full_name = 'meta-owner' and phone is null
          from profiles where id = '90000000-0000-4000-8000-000000000002'), 'metadata role owner must still sign up as a customer';
  assert (select not public from storage.buckets where id = 'job-photos'), 'job-photos must be private';
  assert (select count(*) = 1 and not bool_or(live) from app_settings), 'demo database must start not live';
  assert (select max_service_miles = 30 from rate_card where id = 1), 'default service area is 30 miles';
end $$;

-- ---------------------------------------------------------------------------
-- Signed-in behaviour
-- ---------------------------------------------------------------------------
set local role authenticated;
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  jordan uuid := '22222222-2222-4222-8222-222222222222';
  maria uuid := '33333333-3333-4333-8333-333333333333';
  dev uuid := '44444444-4444-4444-8444-444444444444';
  priya uuid := '55555555-5555-4555-8555-555555555555';
  owner_id uuid := '66666666-6666-4666-8666-666666666666';
  sam uuid := '77777777-7777-4777-8777-777777777777';
  invitee uuid := '90000000-0000-4000-8000-000000000003';
  wrong uuid := '90000000-0000-4000-8000-000000000004';
  pending uuid := '90000000-0000-4000-8000-000000000005';
  expired_u uuid := '90000000-0000-4000-8000-000000000006';
  revoked_u uuid := '90000000-0000-4000-8000-000000000007';
  other_id uuid := '90000000-0000-4000-8000-000000000009';
  tok_expired uuid := 'e0000000-0000-4000-8000-000000000001';
  tok_owner uuid := 'e0000000-0000-4000-8000-000000000002';
  tok_alex uuid := 'e0000000-0000-4000-8000-000000000003';
  tok_pending uuid := 'e0000000-0000-4000-8000-000000000004';
  j_active uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  j_maria uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  j_priya uuid := 'aaaaaaaa-0000-4000-8000-000000000005';
  unknown_info constant jsonb := '{"email": null, "full_name": null, "valid": false}';
  photo_a text := '77777777-7777-4777-8777-777777777777/rooms/a.jpg';
  photo_b text := '77777777-7777-4777-8777-777777777777/rooms/b.jpg';
  photo_private text := '77777777-7777-4777-8777-777777777777/rooms/private.jpg';
  crew_after text := '22222222-2222-4222-8222-222222222222/after/1.jpg';
  slot timestamptz := now() + interval '6 days';
  far_lat double precision := 42.7325;  -- Lansing, roughly 55 miles from the Ypsilanti hub
  far_lng double precision := -84.5555;
  plain_room jsonb := '[{"room_name":"Kitchen","room_type":"kitchen","customer_photo_url":"/demo/rooms/kitchen-dirty.svg"}]';
  inv jsonb; inv2 jsonb; inv_rev jsonb; crew jsonb; member jsonb; q jsonb; rooms jsonb;
  ids uuid[]; uid uuid; n int; job uuid; rid uuid; r record; base_before numeric;
begin
  -- The demo reset still works in a database that is not live.
  perform pg_temp.as_user(sam);
  perform reset_demo();
  assert (select not live from app_settings where id = 1), 'signed-in users can read app_settings';

  -- ---- Profile privacy: own row, or everything for the owner -----------------
  perform pg_temp.as_user(alex);
  assert (select count(*) from profiles) = 1 and exists (select 1 from profiles where id = alex),
    'a customer sees only their own profile';
  assert not exists (select 1 from profiles where id = maria), 'a customer read another customer''s profile';
  update profiles set phone = '734-555-0100' where id = alex;
  update profiles set full_name = 'hijacked' where id = maria;
  get diagnostics n = row_count;
  assert n = 0, 'a customer updated another profile';
  perform pg_temp.fails(format('update public.profiles set role = ''owner'' where id = %L', alex), 'permission denied for table profiles');
  perform pg_temp.fails(format('update public.profiles set role = ''crew'' where id = %L', alex), 'permission denied for table profiles');
  perform pg_temp.fails(format('update public.profiles set crew_active = true where id = %L', alex), 'permission denied for table profiles');
  perform pg_temp.fails(format('update public.profiles set online = true where id = %L', alex), 'permission denied for table profiles');
  perform pg_temp.fails(format('update public.profiles set clean_credits = 99 where id = %L', alex), 'permission denied for table profiles');
  perform pg_temp.fails(format('insert into public.profiles (id, role) values (%L, ''owner'')', gen_random_uuid()), 'permission denied for table profiles');
  perform pg_temp.as_user(jordan);
  assert (select count(*) from profiles) = 1, 'a cleaner sees only their own profile';
  perform pg_temp.as_user(owner_id);
  assert (select count(*) from profiles) >= 17 and exists (select 1 from profiles where id = maria and full_name = 'Maria Chen'),
    'the owner sees every profile';
  assert (select phone = '734-555-0100' from profiles where id = alex), 'a customer can set their own phone';

  -- ---- Owner-only crew management ------------------------------------------
  foreach uid in array array[alex, jordan] loop
    perform pg_temp.as_user(uid);
    perform pg_temp.fails('select public.invite_crew(''x@example.invalid'', ''X'')', 'Owners only');
    perform pg_temp.fails('select public.list_crew()', 'Owners only');
    perform pg_temp.fails(format('select public.set_crew_active(%L, false)', jordan), 'Owners only');
    perform pg_temp.fails(format('select public.set_crew_active(%L, true)', uid), 'Owners only');
    perform pg_temp.fails(format('select public.revoke_crew_invite(%L)', gen_random_uuid()), 'Owners only');
    assert (select count(*) from crew_invites) = 0, 'a non-owner read crew_invites';
    perform pg_temp.fails('insert into public.crew_invites (email) values (''me@example.invalid'')', 'permission denied for table crew_invites');
    perform pg_temp.fails('select public.go_live(''me@example.invalid'')', 'permission denied for function go_live');
    perform pg_temp.fails('update public.app_settings set live = true where id = 1', 'permission denied for table app_settings');
  end loop;

  -- ---- Inviting ------------------------------------------------------------
  perform pg_temp.as_user(owner_id);
  assert (select count(*) from crew_invites) = 4, 'the owner reads crew_invites';
  inv := invite_crew('  Invitee@Example.INVALID ', '  Ina Vite ');
  assert (select array_agg(k order by k) from jsonb_object_keys(inv) k) = array['email', 'expires_at', 'id', 'token'], 'invite_crew shape';
  assert inv ->> 'email' = 'invitee@example.invalid', 'invite email is stored lower-cased';
  assert (inv ->> 'expires_at')::timestamptz = now() + interval '14 days', 'invites last 14 days';
  assert crew_invite_info((inv ->> 'token')::uuid) = '{"email": "invitee@example.invalid", "full_name": "Ina Vite", "valid": true}'::jsonb,
    'crew_invite_info for a pending invite';
  inv2 := invite_crew('invitee@example.invalid', 'Ina Vite');
  assert inv2 ->> 'token' <> inv ->> 'token' and inv2 ->> 'id' <> inv ->> 'id', 're-inviting issues a new link';
  assert crew_invite_info((inv ->> 'token')::uuid) = unknown_info, 'a replaced invite must look unknown';
  assert crew_invite_info(gen_random_uuid()) = unknown_info, 'unknown token';
  assert crew_invite_info(null) = unknown_info, 'null token';
  assert crew_invite_info(tok_expired) = unknown_info, 'an expired invite must look unknown';
  inv_rev := invite_crew('revoked@example.invalid', null);
  perform revoke_crew_invite((inv_rev ->> 'id')::uuid);
  perform revoke_crew_invite((inv_rev ->> 'id')::uuid); -- revoking twice is harmless
  assert crew_invite_info((inv_rev ->> 'token')::uuid) = unknown_info, 'a revoked invite must look unknown';
  perform pg_temp.fails(format('select public.revoke_crew_invite(%L)', gen_random_uuid()), 'Invite not found');
  perform pg_temp.fails('select public.invite_crew(''not-an-email'', null)', 'Enter a valid email address');
  perform pg_temp.fails('select public.invite_crew(null, null)', 'Enter a valid email address');
  perform pg_temp.fails('select public.invite_crew(''crew@clearsweep.demo'', ''Jordan'')', 'That email already belongs to a crew or owner account');
  perform pg_temp.fails('select public.invite_crew(''OWNER@clearsweep.demo'', ''Me'')', 'That email already belongs to a crew or owner account');

  crew := list_crew();
  assert (select array_agg(k order by k) from jsonb_object_keys(crew) k) = array['invites', 'members', 'require_vetting'], 'list_crew shape';
  assert (select count(*) from jsonb_array_elements(crew -> 'invites') e where e ->> 'email' = 'invitee@example.invalid') = 1
     and exists (select 1 from jsonb_array_elements(crew -> 'invites') e where e ->> 'id' = inv2 ->> 'id'),
    're-inviting must leave exactly one pending invite';
  assert not exists (select 1 from jsonb_array_elements(crew -> 'invites') e
                     where e ->> 'email' in ('expired@example.invalid', 'revoked@example.invalid')),
    'expired and revoked invites are not pending';
  assert (select bool_and((select array_agg(k order by k) from jsonb_object_keys(e) k)
                          = array['created_at', 'email', 'emailed_at', 'expires_at', 'full_name', 'id'])
          from jsonb_array_elements(crew -> 'invites') e), 'list_crew must not return invite tokens';
  select e into member from jsonb_array_elements(crew -> 'members') e where e ->> 'id' = jordan::text;
  assert (select array_agg(k order by k) from jsonb_object_keys(member) k)
         = array['crew_active', 'email', 'full_name', 'id', 'jobs_completed', 'online', 'phone', 'vetting'], 'list_crew member shape';
  assert member ->> 'email' = 'crew@clearsweep.demo' and (member ->> 'crew_active')::boolean
     and (member ->> 'jobs_completed')::int = 1, 'list_crew member values';
  assert jsonb_array_length(crew -> 'members') = (select count(*) from profiles where role = 'crew'), 'list_crew lists crew only';

  -- ---- Accepting -----------------------------------------------------------
  perform pg_temp.as_user(wrong);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', inv2 ->> 'token'), 'Sign in with the invited email address');
  perform pg_temp.as_user(pending);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', tok_pending), 'Confirm your email address before joining the crew');
  perform pg_temp.as_user(expired_u);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', tok_expired), 'This invite is no longer valid');
  perform pg_temp.as_user(revoked_u);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', inv_rev ->> 'token'), 'This invite is no longer valid');
  perform pg_temp.as_user(alex);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', tok_alex), 'This account already has bookings and cannot join the crew');
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', tok_owner), 'This account cannot accept a crew invite');
  assert is_owner(), 'the owner lost owner status';

  perform pg_temp.as_user(invitee);
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', inv ->> 'token'), 'This invite is no longer valid');
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', gen_random_uuid()), 'This invite is no longer valid');
  assert not is_crew() and (select count(*) from jobs) = 0, 'an invited customer is not crew yet';
  perform accept_crew_invite((inv2 ->> 'token')::uuid); -- auth email is "Invitee@Example.invalid": case-insensitive
  assert is_crew() and (select role = 'crew' and crew_active from profiles where id = invitee), 'accepting makes active crew';
  assert (select count(*) from jobs where status = 'open') >= 3, 'active crew see open jobs';
  perform pg_temp.fails(format('select public.accept_crew_invite(%L)', inv2 ->> 'token'), 'This invite is no longer valid');
  assert crew_invite_info((inv2 ->> 'token')::uuid) = unknown_info, 'an accepted invite must look unknown';
  perform pg_temp.as_user(owner_id);
  assert (select accepted_by = invitee and accepted_at is not null from crew_invites where id = (inv2 ->> 'id')::uuid), 'invite records who accepted';
  perform pg_temp.fails(format('select public.revoke_crew_invite(%L)', inv2 ->> 'id'), 'This invite was already accepted');
  crew := list_crew();
  assert exists (select 1 from jsonb_array_elements(crew -> 'members') e
                 where e ->> 'id' = invitee::text and e ->> 'email' = 'Invitee@Example.invalid' and (e ->> 'jobs_completed')::int = 0)
     and not exists (select 1 from jsonb_array_elements(crew -> 'invites') e where e ->> 'email' = 'invitee@example.invalid'),
    'an accepted invite moves from invites to members';

  -- ---- Entry notes ---------------------------------------------------------
  perform pg_temp.as_user(maria);
  perform set_job_access(j_maria, E'  Door code 1234, lockbox on the rail \n');
  assert (select notes from job_access where job_id = j_maria) = 'Door code 1234, lockbox on the rail', 'the customer reads their entry notes';
  perform set_job_access(j_maria, 'Door code 5678');
  assert (select notes from job_access where job_id = j_maria) = 'Door code 5678', 'entry notes can be replaced';
  perform pg_temp.fails(format('select public.set_job_access(%L, repeat(''x'', 1001))', j_maria), 'Entry instructions are limited to 1000 characters');
  perform set_job_access(j_maria, repeat('x', 1000));
  perform set_job_access(j_maria, 'Door code 5678');
  perform pg_temp.fails(format('insert into public.job_access (job_id, notes) values (%L, ''x'')', j_priya), 'permission denied for table job_access');
  perform pg_temp.fails(format('update public.job_access set notes = ''x'' where job_id = %L', j_maria), 'permission denied for table job_access');
  perform pg_temp.fails(format('delete from public.job_access where job_id = %L', j_maria), 'permission denied for table job_access');
  perform pg_temp.as_user(alex);
  perform pg_temp.fails(format('select public.set_job_access(%L, ''let me in'')', j_maria), 'Not your job');
  assert (select count(*) from job_access) = 0, 'another customer read entry notes';
  foreach uid in array array[jordan, invitee] loop
    perform pg_temp.as_user(uid);
    assert exists (select 1 from jobs where id = j_maria and status = 'open'), 'active crew see the open job';
    assert (select count(*) from job_access) = 0, 'unassigned crew read entry notes of an open job';
    perform pg_temp.fails(format('select public.set_job_access(%L, ''let me in'')', j_maria), 'Not your job');
  end loop;
  perform pg_temp.as_user(owner_id);
  assert (select notes from job_access where job_id = j_maria) = 'Door code 5678', 'the owner reads entry notes';
  perform pg_temp.fails(format('select public.set_job_access(%L, ''owner edit'')', j_maria), 'Not your job');
  perform pg_temp.as_user(jordan);
  perform accept_job(j_maria);
  assert (select notes from job_access where job_id = j_maria) = 'Door code 5678', 'the assigned cleaner reads entry notes';
  perform pg_temp.as_user(invitee);
  assert (select count(*) from job_access) = 0 and not exists (select 1 from jobs where id = j_maria),
    'another cleaner read an assigned job or its entry notes';
  perform pg_temp.as_user(maria);
  perform set_job_access(j_maria, '   ');
  assert (select count(*) from job_access where job_id = j_maria) = 0, 'empty notes delete the row';
  perform set_job_access(j_maria, null);

  -- ---- Private photos ------------------------------------------------------
  perform pg_temp.as_user(sam);
  q := quote_job('baseline_deep', 'deep', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, slot, 'plus');
  assert (q ->> 'serviceable')::boolean and (q ->> 'max_service_miles')::numeric = 30, 'a nearby quote is serviceable';
  rooms := jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'room_type', 'kitchen',
    'customer_photo_url', 'sb://job-photos/' || photo_a,
    'detail_photos', jsonb_build_array(jsonb_build_object('checkpoint', 'Oven', 'url', 'sb://job-photos/' || photo_b))));
  job := confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
    'baseline_deep', 'deep', 'Test location', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, rooms, 'plus');
  assert (select (quote ->> 'serviceable')::boolean from jobs where id = job), 'the stored quote records serviceable';
  perform set_job_access(job, 'Key under the mat');
  select id into strict rid from job_rooms where job_id = job;
  assert can_view_photo(photo_a) and can_view_photo(photo_b), 'the customer views photos on their job';
  assert not can_view_photo(photo_private) and not can_view_photo('nobody/none.jpg') and can_view_photo(null) is not true,
    'unreferenced objects are not viewable through a job';
  assert (select count(*) from storage.objects where bucket_id = 'job-photos' and name like sam::text || '/%') = 3,
    'a user reads everything in their own folder';

  perform pg_temp.as_user(alex);
  assert not can_view_photo(photo_a) and not can_view_photo(photo_b), 'another customer viewed a photo';
  assert (select count(*) from storage.objects where bucket_id = 'job-photos') = 0, 'another customer read stored objects';
  -- Referencing somebody else's object must not be a way to gain access to it.
  q := quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, slot);
  rooms := jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', 'sb://job-photos/' || photo_private));
  begin
    perform confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
      'one_time', 'standard', 'Test location', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, rooms);
    raise exception 'Expected a foreign photo reference to be rejected';
  exception when raise_exception then
    if sqlerrm <> 'Invalid photo reference' then raise; end if;
  end;
  rooms := jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', '/demo/rooms/kitchen-dirty.svg',
    'detail_photos', jsonb_build_array(jsonb_build_object('checkpoint', 'Oven', 'url', 'sb://job-photos/' || photo_private))));
  begin
    perform confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
      'one_time', 'standard', 'Test location', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, rooms);
    raise exception 'Expected a foreign detail photo reference to be rejected';
  exception when raise_exception then
    if sqlerrm <> 'Invalid photo reference' then raise; end if;
  end;

  foreach uid in array array[jordan, invitee] loop
    perform pg_temp.as_user(uid);
    assert can_view_photo(photo_a) and can_view_photo(photo_b), 'active crew view room photos of an open job';
    assert (select count(*) from storage.objects where bucket_id = 'job-photos' and name like sam::text || '/%') = 2, 'crew read only the referenced objects';
    assert not exists (select 1 from job_access where job_id = job), 'open-job crew read entry notes';
  end loop;
  perform pg_temp.as_user(owner_id);
  assert can_view_photo(photo_a) and (select count(*) from storage.objects where bucket_id = 'job-photos' and name like sam::text || '/%') = 3,
    'the owner reads every stored photo';

  perform pg_temp.as_user(jordan);
  perform accept_job(job);
  perform start_job(job);
  assert (select notes from job_access where job_id = job) = 'Key under the mat', 'the assigned cleaner reads entry notes';
  perform pg_temp.fails(format('select public.crew_update_room(%L, %L, null, null)', rid, 'sb://job-photos/' || photo_private), 'Invalid photo reference');
  perform pg_temp.fails(format('select public.crew_update_room(%L, null, %L, null)', rid, 'sb://job-photos/' || photo_private), 'Invalid photo reference');
  perform pg_temp.fails(format('select public.add_job_photo(%L, ''before'', ''Oven'', %L)', rid, 'sb://job-photos/' || photo_private), 'Invalid photo reference');
  perform crew_update_room(rid, 'sb://job-photos/' || crew_after, 'sb://job-photos/' || crew_after, true);
  perform add_job_photo(rid, 'after', 'Oven', 'sb://job-photos/' || jordan::text || '/after/2.jpg');
  assert can_view_photo(photo_a) and can_view_photo(crew_after), 'the assigned cleaner views the job''s photos';
  perform pg_temp.as_user(invitee);
  assert not can_view_photo(photo_a) and not can_view_photo(crew_after), 'another cleaner viewed photos of an assigned job';
  assert (select count(*) from storage.objects where bucket_id = 'job-photos') = 0, 'another cleaner read stored objects';
  perform pg_temp.as_user(sam);
  assert can_view_photo(crew_after) and can_view_photo(jordan::text || '/after/2.jpg'), 'the customer views the cleaner''s photos';
  perform pg_temp.as_user(alex);
  assert not can_view_photo(crew_after), 'another customer viewed a cleaner''s photo';

  -- ---- Names ---------------------------------------------------------------
  -- Jordan is now assigned to Alex's, Maria's and Sam's jobs; Dev's and Priya's are open.
  perform pg_temp.as_user(alex);
  ids := array(select id from people_names(array[alex, jordan, maria, owner_id, invitee, other_id]) order by id);
  assert ids = array[alex, jordan], format('a customer gets only people on their jobs, got %s', ids);
  assert (select full_name from people_names(array[jordan])) = 'Jordan Lee · Sparkle Squad', 'people_names returns the name';
  assert (select count(*) from people_names(null)) = 0 and (select count(*) from people_names('{}')) = 0, 'no ids, no names';
  perform pg_temp.as_user(jordan);
  ids := array(select id from people_names(array[alex, maria, dev, priya, sam, owner_id, invitee, other_id]) order by id);
  assert ids = array[alex, maria, dev, priya, sam], format('crew get their customers and open-job customers, got %s', ids);
  perform pg_temp.as_user(invitee);
  ids := array(select id from people_names(array[alex, maria, dev, priya, sam, owner_id, jordan, other_id]) order by id);
  assert ids = array[dev, priya], format('crew without jobs get open-job customers only, got %s', ids);
  perform pg_temp.as_user(owner_id);
  ids := array(select id from people_names(array[alex, maria, dev, priya, sam, jordan, invitee, other_id]) order by id);
  assert cardinality(ids) = 8, 'the owner gets every name';

  perform pg_temp.as_user(alex);
  assert (select jsonb_agg(jsonb_build_array(id, role) order by role) from job_people(j_active))
         = jsonb_build_array(jsonb_build_array(jordan, 'crew'), jsonb_build_array(alex, 'customer')), 'job_people for the customer';
  assert (select count(*) from job_people(j_maria)) = 0, 'job_people leaked another customer''s job';
  perform pg_temp.as_user(invitee);
  assert (select jsonb_agg(jsonb_build_array(id, full_name, role)) from job_people(j_priya))
         = jsonb_build_array(jsonb_build_array(priya, 'Priya Shah', 'customer')), 'job_people for an open job';
  assert (select count(*) from job_people(j_active)) = 0, 'job_people leaked an assigned job to another cleaner';
  perform pg_temp.as_user(owner_id);
  assert (select count(*) from job_people(j_active)) = 2 and (select count(*) from job_people(gen_random_uuid())) = 0, 'job_people for the owner';

  -- ---- Deactivating a cleaner ------------------------------------------------
  perform pg_temp.as_user(jordan);
  perform set_online(true);
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.set_crew_active(%L, false)', alex), 'Not a crew member');
  perform pg_temp.fails(format('select public.set_crew_active(%L, false)', owner_id), 'Not a crew member');
  perform pg_temp.fails(format('select public.set_crew_active(%L, null)', jordan), 'Choose active or inactive');
  assert is_owner(), 'the owner lost owner status';
  perform set_crew_active(jordan, false);
  assert (select role = 'crew' and not crew_active and not online from profiles where id = jordan), 'deactivating also takes the cleaner offline';
  assert exists (select 1 from jsonb_array_elements(list_crew() -> 'members') e where e ->> 'id' = jordan::text and not (e ->> 'crew_active')::boolean),
    'list_crew still lists a deactivated cleaner';

  perform pg_temp.as_user(jordan);
  assert not is_crew(), 'a deactivated cleaner passed is_crew()';
  assert (select count(*) from jobs where status = 'open') = 0, 'a deactivated cleaner saw open jobs';
  assert (select count(*) from job_rooms where job_id = j_priya) = 0 and (select count(*) from job_people(j_priya)) = 0,
    'a deactivated cleaner saw an open job''s details';
  perform pg_temp.fails(format('select public.accept_job(%L)', j_priya), 'Only crews can accept jobs');
  perform pg_temp.fails('select public.set_online(true)', 'Your crew account is not active');
  perform set_online(false);
  ids := array(select id from people_names(array[alex, dev, priya]) order by id);
  assert ids = array[alex], format('a deactivated cleaner gets only their own customers, got %s', ids);
  -- ...but can still finish what was already theirs.
  assert (select count(*) from jobs where crew_id = jordan and id in (j_active, j_maria, job)) = 3, 'assigned jobs stay assigned and visible';
  assert (select notes from job_access where job_id = job) = 'Key under the mat', 'assigned cleaner keeps entry notes after deactivation';
  for r in select id from job_rooms where job_id = j_active and crew_after_photo_url is null loop
    perform crew_update_room(r.id, '/demo/rooms/kitchen-dirty.svg', '/demo/rooms/kitchen-clean.svg', true);
  end loop;
  perform submit_job(j_active);
  assert (select status = 'pending_review' from jobs where id = j_active), 'a deactivated cleaner could not finish an assigned job';
  perform submit_job(job);

  perform pg_temp.as_user(owner_id);
  perform set_crew_active(jordan, true);
  perform pg_temp.as_user(jordan);
  assert is_crew() and (select count(*) from jobs where status = 'open') >= 2, 'reactivated crew see open jobs again';
  perform set_online(true);
  perform accept_job(j_priya);

  -- ---- Service area ----------------------------------------------------------
  perform pg_temp.as_user(alex);
  q := quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.5295, -83.7802, slot);
  assert (q ->> 'serviceable')::boolean and (q ->> 'distance_miles')::numeric = 21.5, 'Priya''s Brighton address (21.5 mi) must stay serviceable';
  q := quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', null, null, slot);
  assert (q ->> 'serviceable')::boolean and q ->> 'distance_miles' is null and (q ->> 'max_service_miles')::numeric = 30,
    'a quote without an address is serviceable';
  q := quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', far_lat, far_lng, slot);
  assert not (q ->> 'serviceable')::boolean and (q ->> 'distance_miles')::numeric > 30 and (q ->> 'max_service_miles')::numeric = 30,
    'beyond max_service_miles is not serviceable';
  select count(*) into n from jobs where customer_id = alex;
  begin
    perform confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
      'one_time', 'standard', 'Far away', far_lat, far_lng, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, plain_room);
    raise exception 'Expected the booking to be outside the service area';
  exception when sqlstate 'CS005' then
    if sqlerrm <> 'Outside our service area' then raise; end if;
  end;
  -- A deep-clean credit is not spent on a refused booking.
  begin
    perform confirm_clean(gen_random_uuid(), 0, 0, (q ->> 'cancel_free_hours')::numeric,
      'credit_deep', 'deep', 'Far away', far_lat, far_lng, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, plain_room);
    raise exception 'Expected the credit booking to be outside the service area';
  exception when sqlstate 'CS005' then null;
  end;
  begin
    perform confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
      'one_time', 'standard', 'No coordinates', null, null, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, plain_room);
    raise exception 'Expected a booking without coordinates to be refused';
  exception when raise_exception then
    if sqlerrm <> 'Choose your address from the suggestions' then raise; end if;
  end;
  assert (select count(*) from jobs where customer_id = alex) = n and (select clean_credits = 2 from profiles where id = alex),
    'a refused booking left a job or spent a credit';

  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails('select public.save_rate_card(''{"max_service_miles": 0}'', (select updated_at from public.rate_card where id = 1))',
    'Rate card: max_service_miles must be between 1 and 500');
  perform pg_temp.fails('select public.save_rate_card(''{"max_service_miles": 501}'', (select updated_at from public.rate_card where id = 1))',
    'Rate card: max_service_miles must be between 1 and 500');
  perform pg_temp.fails('select public.update_rate_card(''{"max_service_miles": 100}'')', 'permission denied for function update_rate_card');
  select deep_base into base_before from rate_card where id = 1;
  perform save_rate_card('{"max_service_miles": 100}', (select updated_at from rate_card where id = 1));
  assert (select max_service_miles = 100 and deep_base = base_before from rate_card where id = 1), 'the owner edits the service area and nothing else';
  perform pg_temp.as_user(alex);
  q := quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', far_lat, far_lng, slot);
  assert (q ->> 'serviceable')::boolean and (q ->> 'max_service_miles')::numeric = 100, 'a wider service area takes effect';
  perform pg_temp.as_user(owner_id);
  perform save_rate_card('{"max_service_miles": 30}', (select updated_at from rate_card where id = 1));
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Signed-out visitors
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
do $$
declare t text;
begin
  assert crew_invite_info('e0000000-0000-4000-8000-000000000004') = '{"email": "pending@example.invalid", "full_name": null, "valid": true}'::jsonb,
    'a visitor can look up a pending invite';
  assert crew_invite_info('e0000000-0000-4000-8000-000000000001') = '{"email": null, "full_name": null, "valid": false}'::jsonb,
    'a visitor learns nothing from a dead invite';
  perform pg_temp.fails('select public.accept_crew_invite(''e0000000-0000-4000-8000-000000000004'')', 'permission denied for function accept_crew_invite');
  perform pg_temp.fails('select public.is_owner()', 'permission denied for function is_owner');
  perform pg_temp.fails('select public.reset_demo()', 'permission denied for function reset_demo');
  perform pg_temp.fails('select public.go_live(''x@example.invalid'')', 'permission denied for function go_live');
  perform pg_temp.fails('select public.can_view_photo(''x'')', 'permission denied for function can_view_photo');
  foreach t in array array['app_settings', 'crew_invites', 'job_access', 'profiles', 'jobs', 'job_rooms', 'payments', 'messages', 'rate_card', 'hubs'] loop
    perform pg_temp.fails(format('select count(*) from public.%I', t), format('permission denied for table %s', t));
  end loop;
  assert (select count(*) from storage.objects where bucket_id = 'job-photos') = 0, 'a visitor read stored photos';
end $$;
reset role;
select set_config('request.jwt.claims', '', true);

-- ---------------------------------------------------------------------------
-- Privileges, no-hub quotes, and go_live (as the database owner)
-- ---------------------------------------------------------------------------
do $$
declare
  demo_ids uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
  boss uuid := '90000000-0000-4000-8000-000000000008';
  invitee uuid := '90000000-0000-4000-8000-000000000003';
  other_id uuid := '90000000-0000-4000-8000-000000000009';
  expected text[] := array[
    'accept_crew_invite', 'accept_job', 'add_job_photo', 'calc_estimate', 'can_view_job', 'can_view_photo', 'complete_job',
    'confirm_cancellation', 'confirm_clean', 'crew_invite_info', 'crew_update_checkpoints', 'crew_update_room', 'invite_crew',
    'is_crew', 'is_job_participant', 'is_owner', 'job_people', 'list_crew', 'miles_between', 'owner_overview', 'people_names',
    'quote_job', 'request_scope_adjustment', 'reset_demo', 'respond_scope_adjustment', 'review_job', 'revoke_crew_invite',
    'room_checkpoints', 'save_rate_card', 'set_crew_active', 'set_job_access', 'set_online', 'start_job', 'submit_job', 'upsert_hub',
    -- 20261130000017 (pilot operations)
    'assign_job', 'delete_push_subscription', 'generate_recurring_now', 'list_assignable_crew', 'mark_notifications_read',
    'owner_cancel_job', 'release_job', 'report_no_show', 'reschedule_job', 'save_push_subscription', 'set_owner_note',
    'set_visit_preference',
    -- 20261201000019 (pilot payments)
    'crew_can_view_payments', 'owner_mark_paid_offline', 'owner_resolve_unknown_payment', 'owner_retry_payment',
    'owner_payment_notes', 'owner_write_off_payment',
    -- 20261203000020 (polish)
    'job_cleaner_badges', 'owner_set_crew_vetting', 'owner_set_require_vetting',
    -- 20261204000022 (0.8.0: tips, ratings, texts, late fees)
    'crew_on_the_way', 'crew_rating_summary', 'owner_retry_cancel_fee', 'owner_waive_cancel_fee', 'rate_job',
    'set_sms_alerts', 'tip_job',
    -- 20261204000023 (0.8.1: simulation findings)
    'crew_busy', 'crew_earnings_summary', 'crew_jobs_page', 'customer_jobs_page', 'demo_cast', 'owner_jobs_counts',
    'owner_jobs_page'];
  got text[]; hubs_before int; q jsonb;
begin
  -- Signed-out visitors: exactly one function.
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute') order by 1);
  assert got = array['crew_invite_info(uuid)'], format('anon may execute only crew_invite_info, got %s', got);
  -- Nothing is left executable through PUBLIC either.
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace
                 and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))
               order by 1);
  assert got = '{}', format('functions executable by PUBLIC: %s', got);
  -- Signed-in users: the app's RPCs and the RLS helpers, nothing internal.
  got := array(select distinct p.proname::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace and has_function_privilege('authenticated', p.oid, 'execute') order by 1);
  assert got = array(select unnest(expected) order by 1), format('unexpected authenticated function grants: %s', got);
  assert not has_function_privilege('authenticated', 'public.go_live(text)', 'execute')
     and not has_function_privilege('anon', 'public.go_live(text)', 'execute'), 'go_live must not be callable through the API';
  assert has_function_privilege('service_role', 'public.go_live(text)', 'execute'), 'go_live stays available to the service role';
  assert not has_table_privilege('authenticated', 'public.crew_invites', 'insert, update, delete')
     and not has_table_privilege('authenticated', 'public.job_access', 'insert, update, delete')
     and not has_table_privilege('authenticated', 'public.app_settings', 'insert, update, delete'), 'new tables allow no direct writes';
  assert not has_table_privilege('authenticated', 'public.profiles', 'update')
     and has_column_privilege('authenticated', 'public.profiles', 'phone', 'update')
     and not has_column_privilege('authenticated', 'public.profiles', 'role', 'update')
     and not has_column_privilege('authenticated', 'public.profiles', 'crew_active', 'update')
     and not has_column_privilege('authenticated', 'public.profiles', 'online', 'update'), 'profile column grants';
  assert (select array_agg(column_name::text order by column_name::text) from information_schema.column_privileges
          where table_schema = 'public' and table_name = 'profiles' and grantee = 'authenticated' and privilege_type = 'UPDATE')
         = array['address', 'crew_radius_miles', 'full_name', 'lat', 'lng', 'notify_email', 'notify_push', 'phone'], 'self-update columns';

  -- Functions added by later migrations start closed.
  create function public.zz_future_probe() returns integer language sql as 'select 1';
  assert not has_function_privilege('anon', 'public.zz_future_probe()', 'execute')
     and not has_function_privilege('authenticated', 'public.zz_future_probe()', 'execute')
     and (select p.proacl is not null and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
          from pg_proc p where p.oid = 'public.zz_future_probe()'::regprocedure),
    'a new function must not be executable by anon, authenticated or PUBLIC';
  drop function public.zz_future_probe();
  -- Replacing a function keeps its explicit grants.
  create or replace function public.crew_invite_info(p_token uuid) returns jsonb
  language sql stable security definer set search_path = public as $f$
    select jsonb_build_object('email', i.email, 'full_name', i.full_name, 'valid', i.id is not null)
    from (select 1) one
    left join crew_invites i
      on i.token = p_token and i.accepted_at is null and i.revoked_at is null and i.expires_at > now();
  $f$;
  assert has_function_privilege('anon', 'public.crew_invite_info(uuid)', 'execute'), 'replacing crew_invite_info dropped its anon grant';

  -- No active hub: nothing is serviceable.
  q := compute_quote('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, null, null);
  assert (q ->> 'serviceable')::boolean, 'baseline quote should be serviceable';
  update hubs set active = false where active;
  q := compute_quote('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, null, null);
  assert not (q ->> 'serviceable')::boolean and q ->> 'hub_id' is null, 'no active hub must not be serviceable';
  q := compute_quote('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', null, null, null, null);
  assert (q ->> 'serviceable')::boolean, 'a quote without an address stays serviceable';
  update hubs set active = true where id = 'bbbbbbbb-0000-4000-8000-000000000001';
  select count(*) into hubs_before from hubs;

  -- go_live refuses bad input and changes nothing.
  perform pg_temp.fails('select public.go_live(''nobody@example.invalid'')', 'No account found for nobody@example.invalid. Sign up in the app first.');
  perform pg_temp.fails('select public.go_live(''owner@clearsweep.demo'')', 'Give the email address of the real owner account');
  perform pg_temp.fails('select public.go_live(null)', 'Give the email address of the real owner account');
  perform pg_temp.fails('select public.go_live(''unconfirmed-boss@example.invalid'')',
    'The account for unconfirmed-boss@example.invalid has not confirmed its email address yet');
  assert (select not live from app_settings where id = 1) and (select count(*) from auth.users where id = any (demo_ids)) = 7
     and (select count(*) from profiles where role = 'owner') = 1, 'a refused go_live changed something';

  -- Mischief through the public demo owner before the switch must not survive it.
  update rate_card set deep_base = 1, cleaner_pay_pct = 0.99, updated_by = '66666666-6666-4666-8666-666666666666' where id = 1;
  insert into hubs (name, operator, address, lat, lng, active) values ('Evil hub', 'x', 'x', 42.3, -83.7, true);
  assert public.lock_demo_accounts() >= 1, 'lock_demo_accounts found no seeded accounts';
  assert not exists (select 1 from auth.users where email like '%@clearsweep.demo' and banned_until is distinct from 'infinity'),
    'lock_demo_accounts must ban every seeded account';
  perform public.go_live(' boss@example.INVALID ');
  assert (select count(*) from auth.users where id = any (demo_ids) or email like '%@clearsweep.demo') = 0, 'demo users remain';
  assert (select count(*) from profiles where id = any (demo_ids)) = 0, 'demo profiles remain';
  assert (select count(*) from auth.identities where user_id = any (demo_ids)) = 0, 'demo identities remain';
  assert (select count(*) from jobs where customer_id = any (demo_ids) or crew_id = any (demo_ids)) = 0, 'demo jobs remain';
  assert (select count(*) from jobs where id::text like 'aaaaaaaa-0000-4000-8000-%') = 0, 'seeded jobs remain';
  assert (select count(*) from job_access) = 0, 'entry notes of demo jobs remain';
  assert (select count(*) from crew_invites where email like '%@clearsweep.demo') = 0, 'demo invites remain';
  assert (select live from app_settings where id = 1), 'go_live must set app_settings.live';
  assert (select deep_base = 450 and cleaner_pay_pct = 0.75 and updated_by is null from rate_card where id = 1),
    'go_live must restore the default rate card';
  assert not exists (select 1 from hubs where name = 'Evil hub'), 'go_live must drop hubs added before the switch';
  assert (select role = 'owner' from profiles where id = boss), 'go_live must promote the owner';
  assert (select count(*) from profiles where role = 'owner') = 1, 'exactly one owner after go_live';
  assert (select count(*) from hubs) = 1 and (select count(*) from rate_card) = 1
     and (select count(*) from subscription_plans) = 3, 'go_live must keep hubs, rate card and plans';
  assert (select count(*) from jobs where customer_id = other_id) = 1, 'go_live removed a real customer''s job';
  assert (select role = 'customer' from profiles where id = invitee), 'go_live must drop crew roles granted before the switch';

  perform public.go_live('boss@example.invalid'); -- idempotent
  assert (select live from app_settings where id = 1) and (select role = 'owner' from profiles where id = boss)
     and (select count(*) from profiles where role = 'owner') = 1, 'go_live twice';

  -- The demo reset is dead in a live database, for every caller.
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');
  perform pg_temp.as_user('77777777-7777-4777-8777-777777777777');
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');
end $$;

set local role authenticated;
do $$
begin
  perform pg_temp.as_user('90000000-0000-4000-8000-000000000008');
  assert is_owner() and (select live from app_settings where id = 1), 'the promoted owner signs in as owner';
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');
  perform pg_temp.fails('select public.go_live(''boss@example.invalid'')', 'permission denied for function go_live');
  assert jsonb_array_length(list_crew() -> 'members') = 0 and jsonb_array_length(list_crew() -> 'invites') = 0,
    'go_live leaves no crew or invites from before the switch';
  assert (select count(*) from profiles) >= 3, 'the real owner reads profiles';
  perform invite_crew('fresh-cleaner@example.invalid', 'Fresh Cleaner');
  assert jsonb_array_length(list_crew() -> 'invites') = 1, 'the real owner invites crew';
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Review fixes (migration 16), run in a database that is now live
-- ---------------------------------------------------------------------------
do $$
declare
  boss uuid := '90000000-0000-4000-8000-000000000008';
  cust uuid := gen_random_uuid(); cleaner uuid := gen_random_uuid(); other uuid := gen_random_uuid();
  slot timestamptz := now() + interval '6 days';
  q jsonb; job uuid; rid uuid; rooms jsonb; tok uuid;
begin
  -- Three real accounts; one becomes a cleaner through a real invite.
  insert into auth.users (id, email, email_confirmed_at) values
    (cust, 'cust16@example.invalid', now()), (cleaner, 'cleaner16@example.invalid', now()), (other, 'other16@example.invalid', now());
  insert into storage.objects (bucket_id, name) values
    ('job-photos', cust::text || '/rooms/k.jpg'), ('job-photos', cleaner::text || '/after/k.jpg');
  set local role authenticated;
  perform pg_temp.as_user(boss);
  tok := (invite_crew('cleaner16@example.invalid', 'Cleaner Sixteen') ->> 'token')::uuid;
  perform pg_temp.as_user(cleaner);
  perform accept_crew_invite(tok);

  -- Rate card rejects nonsense, accepts sane values.
  perform pg_temp.as_user(boss);
  perform pg_temp.fails($q$select public.save_rate_card('{"deep_base": -100}', (select updated_at from public.rate_card where id = 1))$q$, 'Rate card: deep_base must be between 1 and 100000');
  perform pg_temp.fails($q$select public.save_rate_card('{"deposit_pct": -1}', (select updated_at from public.rate_card where id = 1))$q$, 'Rate card: deposit_pct must be between 0 and 1');
  perform pg_temp.fails($q$select public.save_rate_card('{"cleaner_pay_pct": 5}', (select updated_at from public.rate_card where id = 1))$q$, 'Rate card: cleaner_pay_pct must be between 0 and 1');
  perform pg_temp.fails($q$select public.save_rate_card('{"condition_mult": {"heavy": 99}}', (select updated_at from public.rate_card where id = 1))$q$, 'Rate card: condition multiplier for heavy must be between 0.5 and 5');
  perform save_rate_card('{"deep_base": 460, "deposit_pct": 0.5}', (select updated_at from rate_card where id = 1));
  assert (select deep_base = 460 from rate_card where id = 1), 'a valid rate card saves';

  -- Photo references: external URLs, demo illustrations, other schemes and missing uploads are refused.
  perform pg_temp.as_user(cust);
  q := quote_job('baseline_deep', 'deep', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, slot, null);
  foreach rooms in array array[
    jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', 'https://evil.example/px.gif')),
    jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', '/demo/rooms/kitchen-dirty.svg')),
    jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', 'SB://job-photos/' || cust::text || '/rooms/k.jpg')),
    jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', 'sb://job-photos/' || cust::text || '/rooms/never.jpg')),
    jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', 'sb://job-photos/' || cleaner::text || '/after/k.jpg'))]
  loop
    begin
      perform confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
        'baseline_deep', 'deep', '1 Test St', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, rooms);
      raise exception 'accepted a bad photo reference: %', rooms;
    exception when raise_exception then
      if sqlerrm <> 'Invalid photo reference' then raise; end if;
    end;
  end loop;
  rooms := jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'customer_photo_url', 'sb://job-photos/' || cust::text || '/rooms/k.jpg'));
  job := confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric, (q ->> 'cancel_free_hours')::numeric,
    'baseline_deep', 'deep', '1 Test St', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', slot, slot + interval '3 hours', null, rooms);
  perform set_job_access(job, 'Door code 9911');
  select id into strict rid from job_rooms where job_id = job;

  -- Direct table writes are closed.
  perform pg_temp.fails(format('update public.jobs set estimated_price = 1 where id = %L', job), 'permission denied for table jobs');
  perform pg_temp.fails(format('delete from public.payments where job_id = %L', job), 'permission denied for table payments');
  perform pg_temp.fails(format('insert into public.messages (job_id, sender_id, content, created_at) values (%L, %L, ''x'', now())', job, cust), 'permission denied for table messages');
  insert into messages (job_id, sender_id, content) values (job, cust, 'hello');

  -- The cleaner: no notes while open, notes while working, none once it ends.
  perform pg_temp.as_user(cleaner);
  assert not exists (select 1 from job_access where job_id = job), 'open-job crew read entry notes';
  perform accept_job(job);
  assert (select notes from job_access where job_id = job) = 'Door code 9911', 'assigned cleaner reads entry notes';
  -- Live: a clean can be started from 2 hours before its arrival window (20261203000021).
  perform pg_temp.fails(format('select public.start_job(%L)', job), 'You can start this clean from 2 hours before its arrival window');
  reset role;
  update jobs set scheduled_window = now() + interval '1 hour', scheduled_end = now() + interval '4 hours' where id = job;
  set local role authenticated;
  perform start_job(job);
  perform pg_temp.fails(format('select public.crew_update_room(%L, null, ''/demo/rooms/kitchen-clean.svg'', true)', rid), 'Invalid photo reference');
  perform pg_temp.fails(format('select public.crew_update_room(%L, null, %L, true)', rid, 'sb://job-photos/' || cleaner::text || '/after/never.jpg'), 'Invalid photo reference');
  perform pg_temp.fails(format('select public.crew_update_room(%L, null, ''https://evil.example/a.jpg'', true)', rid), 'Invalid photo reference');
  perform crew_update_room(rid, 'sb://job-photos/' || cleaner::text || '/after/k.jpg', 'sb://job-photos/' || cleaner::text || '/after/k.jpg', true);
  perform submit_job(job);
  assert not exists (select 1 from job_access where job_id = job), 'cleaner read entry notes after submitting';
  perform pg_temp.as_user(cust);
  assert (select notes from job_access where job_id = job) = 'Door code 9911', 'customer keeps their own entry notes';
  perform review_job(job, true);
  perform pg_temp.fails(format('select public.set_job_access(%L, ''new code'')', job), 'This clean is finished');
  perform set_job_access(job, '');
  perform pg_temp.as_user(cleaner);
  assert not exists (select 1 from job_access where job_id = job), 'cleaner read entry notes after completion';
  perform pg_temp.as_user(other);
  assert (select count(*) from jobs) = 0 and (select count(*) from job_access) = 0, 'an unrelated customer read the job';
  reset role;

  -- A second go_live cannot add another owner.
  perform pg_temp.fails('select public.go_live(''other16@example.invalid'')', 'This database is already live with a different owner');
  perform public.go_live('boss@example.invalid');
  assert (select count(*) from profiles where role = 'owner') = 1 and (select role = 'crew' from profiles where id = cleaner),
    'a repeated go_live must not touch real crew';
  assert public.lock_demo_accounts() = 0, 'no demo accounts remain to lock';
end $$;

rollback;
