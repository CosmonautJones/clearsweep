-- Pilot operations (migrations 20261130000017 + 20261130000018): dispatch, owner tools, recurring visits,
-- notifications (recipients per event, reminders, push subscriptions, delivery hand-off),
-- privileges, reset_demo / go_live clean-up.
-- Run against a migrated disposable Supabase *demo* database with psql -v ON_ERROR_STOP=1.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;
-- No signed-in user: what pg_cron and the SQL editor look like to auth.uid().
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

-- Database-owner access from inside the signed-in blocks (fixtures, cron-only functions, and
-- reading tables the API roles cannot).
create function pg_temp.sudo(p_sql text) returns void language plpgsql security definer as $$
begin execute p_sql; end $$;
create function pg_temp.sudo_int(p_sql text) returns bigint language plpgsql security definer as $$
declare n bigint; begin execute p_sql into n; return n; end $$;
create function pg_temp.sudo_text(p_sql text) returns text language plpgsql security definer as $$
declare t text; begin execute p_sql into t; return t; end $$;

create temp table who (id uuid primary key, label text not null);
create temp table seen (user_id uuid, job_id uuid, kind text, title text, body text, created_at_seq bigserial);
grant select on who, seen to public;

-- Every notification written since the last call, as sorted 'who:kind:channels', then clears
-- them (keeping a copy in "seen" for the wording checks at the end). Because it returns *all*
-- rows, comparing the result with an exact array also proves nobody else was notified.
create function pg_temp.take() returns text[] language plpgsql security definer as $$
declare res text[];
begin
  select coalesce(array_agg(coalesce(w.label, n.user_id::text) || ':' || n.kind || ':' || array_to_string(n.channels, '+')
                            order by coalesce(w.label, n.user_id::text), n.kind), '{}')
    into res
  from public.notifications n left join who w on w.id = n.user_id;
  insert into seen (user_id, job_id, kind, title, body) select user_id, job_id, kind, title, body from public.notifications order by created_at, id;
  delete from public.notifications where true;
  return res;
end $$;
create function pg_temp.peek() returns text[] language sql security definer as $$
  select coalesce(array_agg(coalesce(w.label, n.user_id::text) || ':' || n.kind || ':' || array_to_string(n.channels, '+')
                            order by coalesce(w.label, n.user_id::text), n.kind), '{}')
  from public.notifications n left join who w on w.id = n.user_id;
$$;

-- Books as the signed-in customer through the real checkout path.
create function pg_temp.book(p_type text, p_tier text, p_slot timestamptz, p_plan text default null) returns uuid
language plpgsql as $$
declare q jsonb;
begin
  q := public.quote_job(p_type, p_tier, 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, p_slot, p_plan);
  return public.confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric,
    (q ->> 'cancel_free_hours')::numeric, p_type, p_tier, '918 Quartz Lane, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1,
    '{}', 'moderate', p_slot, p_slot + interval '3 hours', null,
    '[{"room_name":"Kitchen","room_type":"kitchen","customer_photo_url":"/demo/rooms/kitchen-dirty.svg"}]', p_plan);
end $$;

-- ---------------------------------------------------------------------------
-- Fixtures (as the database owner)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('9a000000-0000-4000-8000-000000000001', 'casey@example.invalid', now(), '{"full_name":"Casey Crew"}'),
  ('9a000000-0000-4000-8000-000000000002', 'ina@example.invalid', now(), '{"full_name":"Ina Active"}'),
  ('9a000000-0000-4000-8000-000000000004', 'ess@example.invalid', now(), '{"full_name":"Essie Monthly"}'),
  ('9a000000-0000-4000-8000-000000000005', 'plu@example.invalid', now(), '{"full_name":"Pat Biweekly"}'),
  ('9a000000-0000-4000-8000-000000000006', 'pre@example.invalid', now(), '{"full_name":"Prem Weekly"}'),
  ('9a000000-0000-4000-8000-000000000007', 'far@example.invalid', now(), '{"full_name":"Fara Way"}'),
  ('9a000000-0000-4000-8000-000000000008', 'nobase@example.invalid', now(), '{"full_name":"Noah Baseline"}'),
  ('9a000000-0000-4000-8000-000000000009', 'paused@example.invalid', now(), '{"full_name":"Paula Paused"}'),
  ('9a000000-0000-4000-8000-00000000000a', 'nopref@example.invalid', now(), '{"full_name":"Nora Pref"}'),
  ('9a000000-0000-4000-8000-00000000000b', 'edgein@example.invalid', now(), '{"full_name":"Edie In"}'),
  ('9a000000-0000-4000-8000-00000000000c', 'edgeout@example.invalid', now(), '{"full_name":"Otis Out"}'),
  ('9a000000-0000-4000-8000-00000000000d', 'pendingbase@example.invalid', now(), '{"full_name":"Penny Pending"}'),
  ('9a000000-0000-4000-8000-00000000000e', 'Boss17@Example.invalid', now(), '{"full_name":"Real Owner"}'),
  ('9a000000-0000-4000-8000-00000000000f', 'gone@example.invalid', now(), '{"full_name":"Gail Gone"}');
update profiles set role = 'crew', crew_active = true, online = false where id = '9a000000-0000-4000-8000-000000000001';
update profiles set role = 'crew', crew_active = false where id = '9a000000-0000-4000-8000-000000000002';
update profiles set role = 'crew', crew_active = false where id = '9a000000-0000-4000-8000-00000000000f';

insert into who values
  ('11111111-1111-4111-8111-111111111111', 'alex'), ('22222222-2222-4222-8222-222222222222', 'jordan'),
  ('33333333-3333-4333-8333-333333333333', 'maria'), ('44444444-4444-4444-8444-444444444444', 'dev'),
  ('55555555-5555-4555-8555-555555555555', 'priya'), ('66666666-6666-4666-8666-666666666666', 'owner'),
  ('77777777-7777-4777-8777-777777777777', 'sam'),
  ('9a000000-0000-4000-8000-000000000001', 'casey'), ('9a000000-0000-4000-8000-000000000002', 'ina'),
  ('9a000000-0000-4000-8000-000000000004', 'ess'), ('9a000000-0000-4000-8000-000000000005', 'plu'),
  ('9a000000-0000-4000-8000-000000000006', 'pre'), ('9a000000-0000-4000-8000-000000000007', 'far'),
  ('9a000000-0000-4000-8000-000000000008', 'nobase'), ('9a000000-0000-4000-8000-000000000009', 'paused'),
  ('9a000000-0000-4000-8000-00000000000a', 'nopref'), ('9a000000-0000-4000-8000-00000000000b', 'edgein'),
  ('9a000000-0000-4000-8000-00000000000c', 'edgeout'), ('9a000000-0000-4000-8000-00000000000d', 'pendingbase'),
  ('9a000000-0000-4000-8000-00000000000e', 'boss'), ('9a000000-0000-4000-8000-00000000000f', 'gone');

-- Quotes below assume the seeded Ypsilanti hub is the only active one.
update hubs set active = false where id <> 'bbbbbbbb-0000-4000-8000-000000000001';

-- An active subscriber with a completed baseline p_days_ago (America/Detroit) and two rooms:
-- one with the cleaner's After photo, one with only the customer's photo.
create function pg_temp.mk_subscriber(p_id uuid, p_plan text, p_days_ago int, p_weekday int, p_window text,
                                      p_lat double precision default 42.2437, p_lng double precision default -83.6143)
returns uuid language plpgsql as $$
declare
  today date := (now() at time zone 'America/Detroit')::date;
  w timestamptz := ((today - p_days_ago) + time '09:00') at time zone 'America/Detroit';
  j uuid;
begin
  insert into public.jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, lat, lng, sqft, bedrooms, bathrooms, flooring, condition, plan_id, completed_at)
  values (p_id, '22222222-2222-4222-8222-222222222222', 'completed', 'baseline_deep', 'deep', w, w + interval '5 hours',
    '77 Garnet Court, Ypsilanti, MI', p_lat, p_lng, 1400, 3, 2, '{hardwood,tile}', 'moderate', p_plan, w + interval '6 hours')
  returning id into j;
  insert into public.job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_after_photo_url, is_completed) values
    (j, 'Kitchen', 0, 'kitchen', public.room_checkpoints('kitchen', 'deep'), 'old note', 'sb://job-photos/' || p_id || '/rooms/k.jpg',
       'sb://job-photos/22222222-2222-4222-8222-222222222222/after/' || p_id || '.jpg', true),
    (j, 'Den', 1, 'living', public.room_checkpoints('living', 'deep'), null, 'sb://job-photos/' || p_id || '/rooms/d.jpg', null, true);
  update public.profiles set subscription_status = 'active', subscription_plan = p_plan, baseline_job_id = j,
    address = '77 Garnet Court, Ypsilanti, MI', lat = p_lat, lng = p_lng,
    home_sqft = 1400, home_bedrooms = 3, home_bathrooms = 2, home_flooring = '{hardwood,tile}',
    visit_weekday = p_weekday, visit_window = p_window
  where id = p_id;
  return j;
end $$;

do $$
declare
  today date := (now() at time zone 'America/Detroit')::date;
  edge_dow int := extract(dow from today + 11)::int; -- a plus subscriber cleaned 3 days ago is due on today + 11
  j uuid;
begin
  -- Created by the first run.
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-000000000004', 'essential', 25, 3, 'morning');
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-000000000005', 'plus', 10, 0, 'midday');
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-000000000006', 'premium', 1, 6, 'afternoon');
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-00000000000b', 'plus', 3, (edge_dow + 3) % 7, 'evening'); -- today + 14
  -- Not created, each for exactly one reason.
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-00000000000c', 'plus', 3, (edge_dow + 4) % 7, 'morning');  -- today + 15
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-000000000007', 'essential', 40, 1, 'morning', 42.7325, -84.5555); -- Lansing
  j := pg_temp.mk_subscriber('9a000000-0000-4000-8000-000000000008', 'essential', 40, 1, 'morning');
  update profiles set baseline_job_id = null where id = '9a000000-0000-4000-8000-000000000008';
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-000000000009', 'essential', 40, 1, 'morning');
  update profiles set recurring_paused = true where id = '9a000000-0000-4000-8000-000000000009';
  perform pg_temp.mk_subscriber('9a000000-0000-4000-8000-00000000000a', 'essential', 40, null, null);
  j := pg_temp.mk_subscriber('9a000000-0000-4000-8000-00000000000d', 'essential', 40, 1, 'morning');
  update jobs set status = 'pending_review' where id = j;
  delete from notifications where true; -- written by the fixture updates above

  assert (select array_agg(cadence_days order by cadence_days) from subscription_plans where id in ('essential', 'plus', 'premium'))
         = array[7, 14, 28]
     and (select cadence_days from subscription_plans where id = 'essential') = 28
     and (select cadence_days from subscription_plans where id = 'plus') = 14
     and (select cadence_days from subscription_plans where id = 'premium') = 7, 'cadence days per plan';

  -- Date rule on fixed dates (2026-11-28 is a Saturday).
  assert public.next_visit_date('2026-11-01', 28, 2, '2026-11-28') = '2026-12-01', 'today + 3 wins over an overdue cadence date';
  assert public.next_visit_date('2026-11-25', 14, 0, '2026-11-28') = '2026-12-13', 'cadence date moves forward to Sunday';
  assert public.next_visit_date('2026-11-27', 7, 5, '2026-11-28') = '2026-12-04', 'a date already on the weekday does not move';
  assert public.next_visit_date('2026-11-27', 7, 4, '2026-11-28') = '2026-12-10', 'never moves backwards to the weekday';
  assert public.next_visit_date('2026-11-27', 7, 6, '2026-11-28') = '2026-12-05', 'moves forward by one day';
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
  owner_id uuid := '66666666-6666-4666-8666-666666666666';
  sam uuid := '77777777-7777-4777-8777-777777777777';
  casey uuid := '9a000000-0000-4000-8000-000000000001';
  ina uuid := '9a000000-0000-4000-8000-000000000002';
  j_active uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  j_maria uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  j_dev uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  far_slot timestamptz := date_trunc('minute', now()) + interval '6 days';
  all_ch constant text := 'inapp+push+email';
  open_set text[];
  j1 uuid; j2 uuid; j3 uuid; j5 uuid; j6 uuid; j7 uuid; j8 uuid; j9 uuid;
  rid uuid; adj uuid; uid uuid; got text[]; res jsonb; n int; price numeric; dep numeric; t timestamptz; r record; s text;
begin
  open_set := array['casey:job_available:inapp+push', 'jordan:job_available:inapp+push', 'owner:job_booked:' || all_ch];

  -- ---- reset_demo leaves an empty bell and Alex's visit preference -----------
  perform pg_temp.sudo('insert into public.notifications (user_id, kind, title, body, channels) values
    (''11111111-1111-4111-8111-111111111111'', ''x'', ''stale'', ''stale'', ''{inapp}''),
    (''9a000000-0000-4000-8000-000000000001'', ''x'', ''keep'', ''not a demo account'', ''{inapp}'')');
  perform pg_temp.sudo('update public.profiles set visit_weekday = 5, visit_window = ''evening'', recurring_paused = true, notify_push = false
                        where id in (''11111111-1111-4111-8111-111111111111'', ''33333333-3333-4333-8333-333333333333'')');
  perform pg_temp.as_user(owner_id);
  perform set_owner_note(j_maria, 'demo note');
  perform pg_temp.as_user(sam);
  perform reset_demo();
  -- The seed re-created three open jobs; neither the demo accounts nor the real cleaner keep
  -- a notification for them.
  assert pg_temp.peek() = array['casey:x:inapp'], format('reset_demo must clear demo notifications only, got %s', pg_temp.peek());
  assert pg_temp.take() = array['casey:x:inapp'];
  assert pg_temp.sudo_int('select count(*) from public.job_owner_notes') = 0, 'reset_demo must clear owner notes';
  assert pg_temp.sudo_int('select count(*) from public.profiles where id = ''11111111-1111-4111-8111-111111111111''
            and visit_weekday = 2 and visit_window = ''morning'' and not recurring_paused and notify_push
            and subscription_status = ''active''') = 1, 'reset_demo keeps Alex subscribed with Tuesday mornings';
  assert pg_temp.sudo_int('select count(*) from public.profiles where id = ''33333333-3333-4333-8333-333333333333''
            and visit_weekday is null and visit_window is null and not recurring_paused and notify_push') = 1,
    'reset_demo clears other demo visit preferences';

  -- ---- Job created open: every active cleaner + the owner ---------------------
  perform pg_temp.as_user(sam);
  j1 := pg_temp.book('baseline_deep', 'deep', far_slot, 'plus');
  perform set_job_access(j1, 'Door code 7391 ZEBRA');
  got := pg_temp.take();
  assert got = open_set, format('job created: %s', got); -- not Ina (deactivated), not the customer
  select estimated_price, deposit_amount into price, dep from jobs where id = j1;
  select id into strict rid from job_rooms where job_id = j1;

  -- ---- Who may call what -----------------------------------------------------
  foreach uid in array array[alex, jordan, sam] loop
    perform pg_temp.as_user(uid);
    perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, jordan), 'Owners only');
    perform pg_temp.fails(format('select public.assign_job(%L, null)', j1), 'Owners only');
    perform pg_temp.fails(format('select public.owner_cancel_job(%L, true, ''x'')', j1), 'Owners only');
    perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', j1), 'Owners only');
    perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', j1), 'Owners only');
    perform pg_temp.fails(format('select public.set_owner_note(%L, ''x'')', j1), 'Owners only');
    perform pg_temp.fails('select * from public.list_assignable_crew()', 'Owners only');
    perform pg_temp.fails('select public.generate_recurring_now()', 'Owners only');
    perform pg_temp.fails('select public.generate_recurring_visits()', 'permission denied for function generate_recurring_visits');
    perform pg_temp.fails('select public.notify_due()', 'permission denied for function notify_due');
    perform pg_temp.fails(format('select public.notify(%L, ''x'', ''t'', ''b'', null)', uid), 'permission denied for function notify');
    perform pg_temp.fails(format('select public.owner_close_job(%L, true, null)', j1), 'permission denied for function owner_close_job');
    perform pg_temp.fails('select count(*) from public.push_subscriptions', 'permission denied for table push_subscriptions');
    perform pg_temp.fails('select count(*) from private.notify_config', 'permission denied for schema private');
    perform pg_temp.fails('select private.set_notify_config(''https://evil.example/x'', ''0123456789abcdef'')', 'permission denied for schema private');
    perform pg_temp.fails('select private.kick_dispatch()', 'permission denied for schema private');
    perform pg_temp.fails('select private.flush_notifications()', 'permission denied for schema private');
    perform pg_temp.fails(format('insert into public.notifications (user_id, kind, title, body, channels) values (%L, ''x'', ''t'', ''b'', ''{inapp}'')', uid),
      'permission denied for table notifications');
    perform pg_temp.fails('update public.notifications set read_at = null where true', 'permission denied for table notifications');
    perform pg_temp.fails('delete from public.notifications where true', 'permission denied for table notifications');
    perform pg_temp.fails(format('insert into public.job_owner_notes (job_id, note) values (%L, ''x'')', j1), 'permission denied for table job_owner_notes');
    perform pg_temp.fails(format('update public.profiles set visit_weekday = 1 where id = %L', uid), 'permission denied for table profiles');
    perform pg_temp.fails(format('update public.profiles set recurring_paused = true where id = %L', uid), 'permission denied for table profiles');
    perform pg_temp.fails(format('update public.jobs set auto_generated = true where id = %L', j1), 'permission denied for table jobs');
  end loop;
  assert pg_temp.take() = '{}', 'refused calls must not notify anyone';

  -- ---- Claim, hand back, assign, reassign, unassign ----------------------------
  perform pg_temp.as_user(jordan);
  perform accept_job(j1);
  got := pg_temp.take();
  assert got = array['sam:crew_assigned:' || all_ch], format('claim: %s', got); -- no job_assigned for a claim

  perform pg_temp.as_user(casey);
  perform pg_temp.fails(format('select public.release_job(%L)', j1), 'You can only hand back a clean before it starts');
  perform pg_temp.as_user(sam);
  perform pg_temp.fails(format('select public.release_job(%L)', j1), 'You can only hand back a clean before it starts');
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.release_job(%L)', j1), 'You can only hand back a clean before it starts');
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails(format('select public.release_job(%L)', gen_random_uuid()), 'You can only hand back a clean before it starts');
  perform release_job(j1);
  assert (select status = 'open' and crew_id is null and accepted_at is null from jobs where id = j1), 'handing back reopens the job';
  got := pg_temp.take();
  -- No job_unassigned for the cleaner who handed it back; the other cleaner can claim it and
  -- the customer hears a new cleaner is being found.
  assert got = array['casey:job_available:inapp+push', 'owner:job_released:' || all_ch, 'sam:crew_changed:' || all_ch], format('release: %s', got);
  assert (select body = 'We''re assigning a new cleaner to your clean.' from seen where kind = 'crew_changed' and user_id = sam and job_id = j1), 'reopened: customer wording';
  perform pg_temp.fails(format('select public.release_job(%L)', j1), 'You can only hand back a clean before it starts');

  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', gen_random_uuid(), jordan), 'Job not found');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, ina), 'Choose an active crew member');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, alex), 'Choose an active crew member');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, owner_id), 'Choose an active crew member');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, gen_random_uuid()), 'Choose an active crew member');
  assert (select status = 'open' and crew_id is null from jobs where id = j1) and pg_temp.take() = '{}', 'a refused assignment changed something';
  perform assign_job(j1, jordan);
  assert (select status = 'accepted' and crew_id = jordan and accepted_at = now() from jobs where id = j1), 'assigning accepts the job for the cleaner';
  got := pg_temp.take();
  assert got = array['jordan:job_assigned:' || all_ch, 'sam:crew_assigned:' || all_ch], format('assign: %s', got);
  perform assign_job(j1, jordan);
  assert pg_temp.take() = '{}', 'assigning the same cleaner again notifies nobody';

  perform assign_job(j1, casey);
  assert (select status = 'accepted' and crew_id = casey from jobs where id = j1), 'reassigning an accepted job';
  got := pg_temp.take();
  assert got = array['casey:job_assigned:' || all_ch, 'jordan:job_unassigned:' || all_ch, 'sam:crew_changed:' || all_ch], format('reassign: %s', got);

  perform assign_job(j1, null);
  assert (select status = 'open' and crew_id is null and accepted_at is null from jobs where id = j1), 'unassigning reopens the job';
  got := pg_temp.take();
  assert got = array['casey:job_unassigned:' || all_ch, 'jordan:job_available:inapp+push', 'sam:crew_changed:' || all_ch], format('unassign: %s', got);
  perform assign_job(j1, null);
  assert pg_temp.take() = '{}', 'unassigning an open job notifies nobody';

  -- A cleaner deactivated after being assigned keeps the job but cannot be given another.
  perform assign_job(j1, casey);
  perform set_crew_active(casey, false);
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j_dev, casey), 'Choose an active crew member');
  perform set_crew_active(casey, true);
  assert (select count(*) from list_assignable_crew()) = 2
     and (select array_agg(id order by full_name, id) from list_assignable_crew()) = (select array_agg(id order by full_name, id) from profiles where id in (jordan, casey)),
    'list_assignable_crew lists active crew only';
  select * into r from list_assignable_crew() where id = casey;
  assert r.full_name = 'Casey Crew' and r.online = false and r.active_jobs = 1, format('list_assignable_crew row for Casey: %s', r);
  select * into r from list_assignable_crew() where id = jordan;
  assert r.online and r.active_jobs = 2, format('Jordan has two unfinished jobs (seeded in-progress + Penny''s baseline in review): %s', r);
  assert pg_temp.take() = array['casey:job_assigned:' || all_ch, 'sam:crew_assigned:' || all_ch];

  -- ---- Start, scope change, chat ---------------------------------------------
  perform pg_temp.as_user(casey);
  perform start_job(j1);
  got := pg_temp.take();
  assert got = array['sam:job_started:inapp+push'], format('start: %s', got);
  perform pg_temp.fails(format('select public.release_job(%L)', j1), 'You can only hand back a clean before it starts');
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, jordan), 'This clean has already started');
  perform pg_temp.fails(format('select public.assign_job(%L, null)', j1), 'This clean has already started');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j1, far_slot + interval '1 day', far_slot + interval '27 hours'),
    'This clean can no longer be rescheduled');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', j1), 'A crew no-show can only be reported on an assigned clean that has not started');

  perform pg_temp.as_user(casey);
  adj := request_scope_adjustment(j1, price + 50, 300, 'Extra room found');
  got := pg_temp.take();
  assert got = array['sam:scope_requested:' || all_ch], format('scope requested: %s', got);
  perform pg_temp.as_user(sam);
  perform respond_scope_adjustment(adj, true);
  got := pg_temp.take();
  assert got = array['casey:scope_answered:inapp+push'], format('scope approved: %s', got); -- and no second job_started
  perform pg_temp.as_user(casey);
  adj := request_scope_adjustment(j1, price + 500, 300, 'Even more');
  perform pg_temp.as_user(sam);
  perform respond_scope_adjustment(adj, false);
  got := pg_temp.take();
  assert got = array['casey:scope_answered:inapp+push', 'sam:scope_requested:' || all_ch], format('scope declined: %s', got);

  -- Customer -> the assigned cleaner and the owner (no email while a cleaner is on the job).
  insert into messages (job_id, sender_id, content) values (j1, sam, 'The side door sticks, code is 7391 ZEBRA');
  assert pg_temp.peek() = array['casey:new_message:inapp+push', 'owner:new_message:inapp+push'], format('chat: %s', pg_temp.peek());
  insert into messages (job_id, sender_id, content) values (j1, sam, 'second message');
  assert pg_temp.peek() = array['casey:new_message:inapp+push', 'owner:new_message:inapp+push'], 'an unread new_message from the last 10 minutes throttles the next';
  perform pg_temp.as_user(casey);
  assert (select count(*) from notifications) = 1 and (select count(*) from notifications where user_id <> casey) = 0, 'a user reads only their own notifications';
  perform pg_temp.as_user(sam);
  assert (select count(*) from notifications) = 0, 'a user read somebody else''s notifications';
  assert mark_notifications_read() = 0, 'mark_notifications_read must not touch other people''s rows';
  -- Still unread, but older than 10 minutes: notify again. The throttle is per recipient: the
  -- owner's unread one is still recent.
  perform pg_temp.sudo(format('update public.notifications set created_at = now() - interval ''11 minutes'' where kind = ''new_message'' and user_id = %L', casey));
  insert into messages (job_id, sender_id, content) values (j1, sam, 'third message');
  assert pg_temp.peek() = array['casey:new_message:inapp+push', 'casey:new_message:inapp+push', 'owner:new_message:inapp+push'], 'throttle window is 10 minutes, per recipient';
  -- Recent but read: notify again.
  perform pg_temp.as_user(casey);
  assert mark_notifications_read(array[gen_random_uuid()]) = 0, 'unknown ids mark nothing';
  assert mark_notifications_read(array(select id from notifications order by created_at limit 1)) = 1, 'mark one by id';
  assert (select count(*) from notifications where read_at is not null) = 1, 'only the listed notification is read';
  assert mark_notifications_read() = 1 and mark_notifications_read() = 0, 'null marks every unread row once';
  assert (select count(*) from notifications where read_at is null) = 0;
  perform pg_temp.as_user(sam);
  insert into messages (job_id, sender_id, content) values (j1, sam, 'fourth message');
  assert cardinality(pg_temp.peek()) = 4, 'a read notification does not throttle';
  -- Cleaner -> the customer only.
  perform pg_temp.as_user(casey);
  insert into messages (job_id, sender_id, content) values (j1, casey, 'On it');
  got := pg_temp.take();
  assert got = array['casey:new_message:inapp+push', 'casey:new_message:inapp+push', 'casey:new_message:inapp+push',
                     'owner:new_message:inapp+push', 'sam:new_message:inapp+push'], format('chat both ways: %s', got);
  -- Owner -> the customer and the assigned cleaner, as "BrightClean".
  perform pg_temp.as_user(owner_id);
  assert (select count(*) from messages where job_id = j1) = 5, 'the owner reads the job chat';
  insert into messages (job_id, sender_id, content) values (j1, owner_id, 'Thanks both');
  got := pg_temp.take();
  assert got = array['casey:new_message:inapp+push', 'sam:new_message:inapp+push'], format('owner message: %s', got);
  assert (select bool_and(body like 'BrightClean sent you a message about the clean on %') and count(*) = 2
          from seen where kind = 'new_message' and job_id = j1 and created_at_seq > (select max(created_at_seq) - 2 from seen)),
    'the owner writes as BrightClean';
  perform pg_temp.fails(format('insert into public.messages (job_id, sender_id, content) values (%L, %L, ''forged'')', j1, sam),
    'new row violates row-level security policy for table "messages"');
  perform pg_temp.fails(format('insert into public.messages (job_id, sender_id, content, created_at) values (%L, %L, ''x'', now())', j1, owner_id),
    'permission denied for table messages');
  -- No cleaner on the job: the owner hears about it, by email too.
  perform pg_temp.as_user(maria);
  insert into messages (job_id, sender_id, content) values (j_maria, maria, 'Anyone there?');
  select count(*) into n from messages where job_id = j_maria;
  got := pg_temp.take();
  assert got = array['owner:new_message:' || all_ch], format('a message on an unassigned job reaches the owner: %s', got);
  assert (select body like 'Maria % sent a message about the clean on %No cleaner is assigned yet.' from seen
          where kind = 'new_message' and job_id = j_maria), 'unassigned-job wording for the owner';
  perform pg_temp.as_user(owner_id);
  assert n >= 1 and (select count(*) from messages where job_id = j_maria) = n, 'the owner reads a customer''s message on an unassigned job';
  insert into messages (job_id, sender_id, content) values (j_maria, owner_id, 'We are here. Moving your clean now.');
  got := pg_temp.take();
  assert got = array['maria:new_message:inapp+push'], format('owner reply on an unassigned job: %s', got);
  -- Still closed to everybody else: another customer, and a cleaner who is not on the job.
  foreach uid in array array[alex, jordan, casey] loop
    perform pg_temp.as_user(uid);
    assert (select count(*) from messages where job_id = j_maria) = 0, 'a stranger read a job chat';
    perform pg_temp.fails(format('insert into public.messages (job_id, sender_id, content) values (%L, %L, ''hi'')', j_maria, uid),
      'new row violates row-level security policy for table "messages"');
  end loop;
  assert pg_temp.take() = '{}';

  -- ---- Submit, reminders, touch-up, approval ----------------------------------
  perform pg_temp.as_user(casey);
  perform crew_update_room(rid, '/demo/rooms/kitchen-dirty.svg', '/demo/rooms/kitchen-clean.svg', true);
  perform submit_job(j1);
  got := pg_temp.take();
  assert got = array['sam:review_ready:' || all_ch], format('submitted: %s', got);
  select auto_approve_at into t from jobs where id = j1;
  assert (select body like '%' || to_char(t at time zone 'America/Detroit', 'Dy, Mon FMDD "at" FMHH12:MI AM') || '%' from seen where kind = 'review_ready'),
    'review_ready names the auto-approve time in America/Detroit';

  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 0, 'no reminder while auto-approval is more than 4 hours away';
  perform pg_temp.sudo(format('update public.jobs set auto_approve_at = now() + interval ''4 hours 1 minute'' where id = %L', j1));
  assert pg_temp.sudo_int('select public.notify_due()') = 0, '4 h 1 min away is too early';
  perform pg_temp.sudo(format('update public.jobs set auto_approve_at = now() + interval ''4 hours'' where id = %L', j1));
  assert pg_temp.sudo_int('select public.notify_due()') = 1, 'review reminder at 4 hours';
  assert pg_temp.peek() = array['sam:review_reminder:' || all_ch], format('review reminder: %s', pg_temp.peek());
  assert pg_temp.sudo_int('select public.notify_due()') = 0 and cardinality(pg_temp.peek()) = 1, 'review reminder is sent once';
  perform pg_temp.as_user(sam);
  assert mark_notifications_read() = 1;
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 0 and cardinality(pg_temp.peek()) = 1, 'a read reminder is not sent again';
  perform pg_temp.fails(format('select pg_temp.sudo(%L)', format(
      'insert into public.notifications (user_id, job_id, kind, title, body, channels) values (%L, %L, ''review_reminder'', ''t'', ''b'', ''{inapp}'')', sam, j1)),
    'duplicate key value violates unique constraint "notifications_once_idx"');

  perform pg_temp.as_user(sam);
  perform review_job(j1, false, jsonb_build_array(jsonb_build_object('room_id', rid, 'note', 'Check the sink')));
  got := pg_temp.take();
  assert got = array['casey:touch_up_requested:' || all_ch, 'sam:review_reminder:' || all_ch], format('touch-up: %s', got);
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 0, 'no review reminder once the job left pending_review';
  perform pg_temp.as_user(casey);
  perform crew_update_room(rid, null, '/demo/rooms/kitchen-clean.svg?retake', true);
  perform submit_job(j1);
  assert pg_temp.take() = array['sam:review_ready:' || all_ch];
  perform pg_temp.as_user(sam);
  perform review_job(j1, true);
  got := pg_temp.take();
  assert got = array['casey:job_paid_out:inapp+push', 'sam:job_completed:' || all_ch], format('completed: %s', got);
  assert (select body like '%$' || to_char((select crew_payout from jobs where id = j1), 'FM999,990.00') || '%' from seen where kind = 'job_paid_out'),
    'the cleaner is told the payout';
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.owner_cancel_job(%L, true, null)', j1), 'This clean is already finished or cancelled');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', j1), 'A customer no-show can only be reported on an assigned or started clean');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j1, jordan), 'This clean has already started');
  assert pg_temp.take() = '{}';

  -- ---- Reschedule --------------------------------------------------------------
  perform pg_temp.as_user(alex);
  j2 := pg_temp.book('one_time', 'standard', far_slot);
  assert pg_temp.take() = open_set;
  select estimated_price into price from jobs where id = j2;
  perform pg_temp.as_user(sam);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot + interval '1 day', far_slot + interval '27 hours'), 'Not your job');
  perform pg_temp.as_user(jordan); -- sees the open job, but is not a party to it
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot + interval '1 day', far_slot + interval '27 hours'), 'Not your job');
  perform pg_temp.as_user(alex);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', gen_random_uuid(), far_slot, far_slot + interval '3 hours'), 'Not your job');
  perform pg_temp.fails(format('select public.reschedule_job(%L, null, %L)', j2, far_slot), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, null)', j2, far_slot), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot + interval '1 day', far_slot + interval '1 day'), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot + interval '1 day', far_slot), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, now() - interval '1 hour', now() + interval '2 hours'), 'Choose a new arrival window');
  -- Bounds (both callers): finite, inside the booking horizon (rate_card.max_days_ahead, 90 Detroit calendar days by
  -- default; it was a fixed 120 days before 20261203000020), 1 to 8 hours long.
  foreach uid in array array[alex, owner_id] loop
    perform pg_temp.as_user(uid);
    perform pg_temp.fails(format('select public.reschedule_job(%L, ''infinity'', ''infinity'')', j2), 'Choose a new arrival window');
    perform pg_temp.fails(format('select public.reschedule_job(%L, %L, ''infinity'')', j2, far_slot), 'Choose a new arrival window');
    perform pg_temp.fails(format('select public.reschedule_job(%L, ''-infinity'', %L)', j2, far_slot), 'Choose a new arrival window');
    perform pg_temp.fails(format('select public.reschedule_job(%L, ''99999-01-01 03:17:00+00'', ''99999-01-01 06:17:00+00'')', j2), 'Pick a date within the next 90 days', 'CS009');
    perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, (((now() at time zone 'America/Detroit')::date + 91 + time '00:30') at time zone 'America/Detroit'), (((now() at time zone 'America/Detroit')::date + 91 + time '00:30') at time zone 'America/Detroit') + interval '3 hours'), 'Pick a date within the next 90 days', 'CS009');
    perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '59 minutes'), 'Choose a new arrival window');
    perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '8 hours 1 minute'), 'Choose a new arrival window');
    perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '5 days'), 'Choose a new arrival window');
  end loop;
  assert pg_temp.take() = '{}' and (select scheduled_window = far_slot and scheduled_end = far_slot + interval '3 hours' from jobs where id = j2), 'an out-of-bounds window was stored';
  perform pg_temp.as_user(owner_id); -- the edges are allowed
  perform reschedule_job(j2, (((now() at time zone 'America/Detroit')::date + 90 + time '10:00') at time zone 'America/Detroit'), (((now() at time zone 'America/Detroit')::date + 90 + time '10:00') at time zone 'America/Detroit') + interval '8 hours');
  perform reschedule_job(j2, far_slot + interval '1 hour', far_slot + interval '2 hours');
  perform reschedule_job(j2, far_slot, far_slot + interval '3 hours');
  assert pg_temp.take() = array['alex:job_rescheduled:' || all_ch], 'three owner moves in a row: one notification';
  -- The same bounds at checkout; the answers that come before the window check are unchanged.
  perform pg_temp.as_user(alex);
  perform pg_temp.fails(format('select pg_temp.book(''one_time'', ''standard'', %L)', 'infinity'::timestamptz), 'Choose a new arrival window');
  foreach t in array array[(((now() at time zone 'America/Detroit')::date + 91 + time '00:30') at time zone 'America/Detroit'), '99999-01-01 03:17:00+00'::timestamptz] loop
    perform pg_temp.fails(format('select pg_temp.book(''one_time'', ''standard'', %L)', t), 'Pick a date within the next 90 days', 'CS009');
  end loop;
  perform pg_temp.fails(format('select public.confirm_clean(gen_random_uuid(), 1, 1, 48, ''one_time'', ''standard'', ''918 Quartz Lane, Ypsilanti, MI'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', %L, %L, null, ''[]'')',
    far_slot, far_slot + interval '30 minutes'), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.confirm_clean(gen_random_uuid(), 1, 1, 48, ''one_time'', ''standard'', ''918 Quartz Lane, Ypsilanti, MI'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', %L, %L, null, ''[]'')',
    far_slot, far_slot + interval '9 hours'), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.confirm_clean(null, 1, 1, 48, ''one_time'', ''standard'', ''x'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', ''infinity'', ''infinity'', null, ''[]'')'),
    'Missing checkout reference');
  perform pg_temp.fails('select public.confirm_clean_base(gen_random_uuid(), 1, 1, 48, ''one_time'', ''standard'', ''x'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', now(), now(), null, ''[]'')',
    'permission denied for function confirm_clean_base');
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails(format('select public.confirm_clean(gen_random_uuid(), 1, 1, 48, ''one_time'', ''standard'', ''x'', 42.25, -83.6, 1200, 2, 1, ''{}'', ''moderate'', ''infinity'', ''infinity'', null, ''[]'')'),
    'Only customers can book');
  perform pg_temp.as_user(alex);
  assert pg_temp.take() = '{}' and (select count(*) from jobs where customer_id = alex and scheduled_window > now() + interval '89 days') = 0, 'a refused booking left something behind';
  -- New window inside the rush period (24 h): not online.
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, now() + interval '23 hours', now() + interval '26 hours'),
    'Too close to the start to change online — message us instead');
  assert pg_temp.take() = '{}' and (select scheduled_window = far_slot from jobs where id = j2), 'a refused reschedule changed something';
  perform reschedule_job(j2, far_slot + interval '2 days', far_slot + interval '2 days 3 hours');
  assert (select scheduled_window = far_slot + interval '2 days' and scheduled_end = far_slot + interval '2 days 3 hours'
                 and estimated_price = price and status = 'open' from jobs where id = j2), 'the customer moves an open job; price unchanged';
  got := pg_temp.take();
  assert got = array['owner:job_rescheduled:' || all_ch], format('customer reschedule, nobody assigned: %s', got);
  perform reschedule_job(j2, far_slot + interval '2 days', far_slot + interval '2 days 3 hours');
  assert pg_temp.take() = '{}', 'rescheduling to the same window notifies nobody';

  perform pg_temp.as_user(owner_id);
  perform assign_job(j2, jordan);
  assert pg_temp.take() = array['alex:crew_assigned:' || all_ch, 'jordan:job_assigned:' || all_ch];
  perform pg_temp.as_user(alex);
  perform reschedule_job(j2, far_slot + interval '3 days', far_slot + interval '3 days 3 hours');
  assert (select status = 'accepted' and crew_id = jordan and estimated_price = price from jobs where id = j2), 'the assigned cleaner stays assigned';
  got := pg_temp.take();
  assert got = array['jordan:job_rescheduled:' || all_ch, 'owner:job_rescheduled:' || all_ch], format('customer reschedule: %s', got);
  perform pg_temp.as_user(jordan); -- the assigned cleaner cannot move it
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '3 hours'), 'Not your job');

  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, now(), now() + interval '3 hours'), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', gen_random_uuid(), far_slot, far_slot + interval '3 hours'), 'Not your job');
  perform reschedule_job(j2, now() + interval '47 hours', now() + interval '50 hours'); -- the owner is not bound by the notice rules
  got := pg_temp.take();
  assert got = array['alex:job_rescheduled:' || all_ch, 'jordan:job_rescheduled:' || all_ch], format('owner reschedule: %s', got);
  -- Current window inside the free-cancellation period quoted at booking (48 h): not online.
  perform pg_temp.as_user(alex);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '3 hours'),
    'Too close to the start to change online — message us instead');
  perform pg_temp.as_user(owner_id);
  perform reschedule_job(j2, now() + interval '49 hours', now() + interval '52 hours');
  perform pg_temp.as_user(alex);
  perform reschedule_job(j2, now() + interval '25 hours', now() + interval '28 hours'); -- 49 h notice, new window past the rush period
  assert (select scheduled_window = now() + interval '25 hours' from jobs where id = j2);
  -- The quoted hours decide, not today's rate card; 48 is only the fallback.
  perform pg_temp.sudo(format('update public.jobs set quote = quote || ''{"cancel_free_hours": 10}'', scheduled_window = now() + interval ''12 hours'' where id = %L', j2));
  perform reschedule_job(j2, far_slot, far_slot + interval '3 hours');
  perform pg_temp.sudo(format('update public.jobs set quote = quote - ''cancel_free_hours'', scheduled_window = now() + interval ''47 hours'' where id = %L', j2));
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '3 hours'),
    'Too close to the start to change online — message us instead');
  perform pg_temp.sudo(format('update public.jobs set scheduled_window = now() + interval ''49 hours'' where id = %L', j2));
  perform reschedule_job(j2, far_slot, far_slot + interval '3 hours');
  -- The rush period comes from the rate card.
  perform pg_temp.sudo('update public.rate_card set rush_hours = 200 where id = 1');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot + interval '1 day', far_slot + interval '27 hours'),
    'Too close to the start to change online — message us instead'); -- 7 days < 200 h
  perform pg_temp.sudo('update public.rate_card set rush_hours = 24 where id = 1');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j_active, far_slot, far_slot + interval '3 hours'),
    'This clean can no longer be rescheduled'); -- in progress
  perform pg_temp.take();

  -- ---- Visit reminders ---------------------------------------------------------
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 0, 'no visit reminder 6 days out';
  perform pg_temp.as_user(owner_id);
  perform reschedule_job(j2, now() + interval '24 hours 1 minute', now() + interval '27 hours');
  perform pg_temp.take();
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 0, '24 h 1 min away is too early';
  perform pg_temp.as_user(owner_id);
  perform reschedule_job(j2, now() + interval '24 hours', now() + interval '27 hours');
  perform pg_temp.take();
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 2, 'visit reminder for the customer and the cleaner';
  got := pg_temp.peek();
  -- 20261204000022: a visit reminder is also a text (sent only to people who turned texts on).
  assert got = array['alex:visit_reminder:' || all_ch || '+sms', 'jordan:visit_reminder:' || all_ch || '+sms'], format('visit reminder: %s', got);
  assert pg_temp.sudo_int('select public.notify_due()') = 0 and cardinality(pg_temp.peek()) = 2, 'visit reminders are sent once';
  -- Moved well away: the old reminder no longer blocks the one for the new time.
  perform pg_temp.as_user(owner_id);
  perform reschedule_job(j2, far_slot, far_slot + interval '3 hours');
  assert pg_temp.take() = array['alex:job_rescheduled:' || all_ch, 'jordan:job_rescheduled:' || all_ch], 'moving a job away withdraws its reminder';
  perform reschedule_job(j2, now() + interval '20 hours', now() + interval '23 hours');
  perform pg_temp.take();
  -- An unassigned (open) job has nobody to arrive: no reminder.
  perform assign_job(j2, null);
  perform pg_temp.take();
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 0, 'no visit reminder for an open job';
  perform pg_temp.as_user(owner_id);
  perform assign_job(j2, jordan);
  perform pg_temp.take();
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.notify_due()') = 2 and pg_temp.sudo_int('select public.notify_due()') = 0, 'reminder after the move, once';
  perform pg_temp.take();

  -- ---- Owner cancel: refund ------------------------------------------------------
  perform pg_temp.as_user(owner_id);
  select deposit_amount into dep from jobs where id = j2;
  assert dep > 0;
  perform pg_temp.fails(format('select public.owner_cancel_job(%L, true, ''x'')', gen_random_uuid()), 'Job not found');
  perform pg_temp.fails(format('select public.owner_cancel_job(%L, null, ''x'')', j2), 'Choose whether to refund the deposit');
  res := owner_cancel_job(j2, true, '  Crew shortage ');
  assert res = jsonb_build_object('refunded', true, 'deposit', dep), format('owner_cancel_job shape: %s', res);
  assert (select status = 'cancelled' and cancel_reason = 'Crew shortage' and cancelled_at = now() and crew_id = jordan from jobs where id = j2), 'owner cancel sets the job cancelled';
  assert (select count(*) = 1 and sum(amount) = -dep from payments where job_id = j2 and kind = 'refund')
     and (select sum(amount) from payments where job_id = j2) = 0
     and not exists (select 1 from payments where job_id = j2 and kind = 'forfeit'), 'a refund offsets the deposit';
  got := pg_temp.take();
  assert got = array['alex:job_cancelled:' || all_ch, 'jordan:job_cancelled:' || all_ch], format('owner cancel: %s', got); -- not the owner
  assert (select body like '%deposit will be refunded%' from seen where kind = 'job_cancelled' and user_id = alex and job_id = j2), 'customer is told about the refund';
  perform pg_temp.fails(format('select public.owner_cancel_job(%L, true, null)', j2), 'This clean is already finished or cancelled');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', j2, far_slot, far_slot + interval '3 hours'), 'This clean can no longer be rescheduled');
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', j2, jordan), 'This clean has already started');
  assert (select count(*) from payments where job_id = j2) = 2 and pg_temp.take() = '{}', 'a refused cancel wrote something';

  -- ---- Owner cancel: forfeit, and a redeemed credit comes back --------------------
  perform pg_temp.as_user(alex);
  assert (select clean_credits from profiles where id = alex) = 2;
  j3 := pg_temp.book('credit_deep', 'deep', far_slot);
  assert (select clean_credits from profiles where id = alex) = 1 and (select credits_redeemed = 1 from jobs where id = j3);
  perform pg_temp.take();
  perform pg_temp.as_user(owner_id);
  res := owner_cancel_job(j3, false, null);
  assert res = jsonb_build_object('refunded', false, 'deposit', 0), format('credit job cancel: %s', res);
  assert (select clean_credits from profiles where id = alex) = 2, 'owner cancel restores the redeemed credit';
  assert (select cancel_reason is null and status = 'cancelled' from jobs where id = j3);
  assert (select count(*) = 1 from payments where job_id = j3 and kind = 'forfeit') and not exists (select 1 from payments where job_id = j3 and kind = 'refund');
  got := pg_temp.take();
  assert got = array['alex:job_cancelled:' || all_ch], format('owner cancel, nobody assigned: %s', got);
  -- A started job: the deposit is kept.
  select deposit_amount into dep from jobs where id = j_active;
  res := owner_cancel_job(j_active, false, 'Unsafe conditions');
  assert res = jsonb_build_object('refunded', false, 'deposit', dep) and dep > 0;
  assert (select count(*) = 1 and sum(amount) = dep from payments where job_id = j_active and kind = 'forfeit')
     and not exists (select 1 from payments where job_id = j_active and kind = 'refund'), 'forfeit records the kept deposit like cancel_job';
  got := pg_temp.take();
  assert got = array['alex:job_cancelled:' || all_ch, 'jordan:job_cancelled:' || all_ch], format('owner cancel in progress: %s', got);
  assert (select body not like '%refunded%' from seen where kind = 'job_cancelled' and user_id = alex and job_id = j_active), 'no refund promised on a forfeit';

  -- ---- Customer cancel: the cleaner and the owner hear about it --------------------
  perform pg_temp.as_user(alex);
  j5 := pg_temp.book('one_time', 'standard', far_slot);
  perform pg_temp.as_user(jordan);
  perform accept_job(j5);
  perform pg_temp.take();
  perform pg_temp.as_user(alex);
  perform confirm_cancellation(j5, 'Plans changed', true);
  got := pg_temp.take();
  assert got = array['jordan:job_cancelled:' || all_ch, 'owner:job_cancelled:' || all_ch], format('customer cancel: %s', got); -- not the customer
  assert (select body like 'Alex % cancelled the standard clean on %' from seen where kind = 'job_cancelled' and user_id = owner_id and job_id = j5),
    'the owner is told the customer cancelled when the customer did';

  -- ---- No-shows ---------------------------------------------------------------------
  j6 := pg_temp.book('one_time', 'standard', far_slot);
  j7 := pg_temp.book('one_time', 'standard', far_slot + interval '1 day');
  -- 20261204000023: a no-show can only be recorded once the arrival window has started.
  reset role;
  update jobs set scheduled_window = now() - interval '10 minutes', scheduled_end = now() + interval '3 hours' where id in (j6, j_maria);
  update jobs set scheduled_window = now() - interval '5 hours', scheduled_end = now() - interval '2 hours' where id = j7;
  set local role authenticated;
  perform pg_temp.take();
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.report_no_show(%L, ''nobody'')', j6), 'Choose crew or customer');
  perform pg_temp.fails(format('select public.report_no_show(%L, null)', j6), 'Choose crew or customer');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', gen_random_uuid()), 'Job not found');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', j6), 'A crew no-show can only be reported on an assigned clean that has not started');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', j6), 'A customer no-show can only be reported on an assigned or started clean');
  perform assign_job(j6, jordan);
  perform set_owner_note(j6, '  Gate is sticky ');
  perform pg_temp.take();
  perform report_no_show(j6, 'crew');
  assert (select status = 'open' and crew_id is null and accepted_at is null from jobs where id = j6), 'a crew no-show reopens the job';
  assert (select note from job_owner_notes where job_id = j6) = E'Gate is sticky\nCrew no-show: Jordan Lee · Sparkle Squad', 'crew no-show is added to the owner note';
  assert not exists (select 1 from payments where job_id = j6 and kind in ('refund', 'forfeit')), 'a crew no-show costs the customer nothing';
  got := pg_temp.take();
  assert got = array['alex:crew_changed:' || all_ch, 'casey:job_available:inapp+push', 'jordan:job_unassigned:' || all_ch], format('crew no-show: %s', got);
  assert (select body = 'We''re assigning a new cleaner to your clean.' from seen where kind = 'crew_changed' and user_id = alex and job_id = j6), 'crew no-show: customer wording';
  perform assign_job(j7, casey);
  perform report_no_show(j7, 'crew');
  assert (select note from job_owner_notes where job_id = j7) = 'Crew no-show: Casey Crew', 'crew no-show creates the owner note';
  perform set_owner_note(j7, repeat('x', 2000));
  perform assign_job(j7, casey);
  perform report_no_show(j7, 'crew');
  assert (select char_length(note) = 2000 and note like '%' || E'\nCrew no-show: Casey Crew' from job_owner_notes where job_id = j7), 'a full note still records the no-show';
  perform pg_temp.take();

  select deposit_amount into dep from jobs where id = j6;
  perform assign_job(j6, casey);
  perform pg_temp.take();
  perform report_no_show(j6, 'customer');
  assert (select status = 'cancelled' and cancel_reason = 'Customer no-show' and cancelled_at = now() from jobs where id = j6), 'a customer no-show cancels the job';
  assert (select count(*) = 1 and sum(amount) = dep from payments where job_id = j6 and kind = 'forfeit')
     and not exists (select 1 from payments where job_id = j6 and kind = 'refund'), 'a customer no-show forfeits the deposit';
  got := pg_temp.take();
  assert got = array['alex:job_cancelled:' || all_ch, 'casey:job_cancelled:' || all_ch], format('customer no-show: %s', got);
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', j6), 'A customer no-show can only be reported on an assigned or started clean');
  -- Also once the cleaner has started (they arrived, nobody let them in).
  perform assign_job(j_maria, jordan);
  perform pg_temp.as_user(jordan);
  perform start_job(j_maria);
  perform pg_temp.as_user(owner_id);
  perform report_no_show(j_maria, 'customer');
  assert (select status = 'cancelled' and cancel_reason = 'Customer no-show' from jobs where id = j_maria)
     and (select count(*) = 1 from payments where job_id = j_maria and kind = 'forfeit'), 'customer no-show on a started job';
  perform pg_temp.take();
  -- Waiting for review is past the point of a no-show.
  perform assign_job(j7, casey);
  perform pg_temp.as_user(casey);
  perform start_job(j7);
  select id into strict rid from job_rooms where job_id = j7;
  perform crew_update_room(rid, '/demo/rooms/kitchen-dirty.svg', '/demo/rooms/kitchen-clean.svg', true);
  perform submit_job(j7);
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', j7), 'A customer no-show can only be reported on an assigned or started clean');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', j7), 'A crew no-show can only be reported on an assigned clean that has not started');
  res := owner_cancel_job(j7, true, null); -- but the owner can still cancel it
  assert (select status = 'cancelled' and auto_approve_at is null from jobs where id = j7);
  perform pg_temp.take();

  -- ---- A cancelled clean stays cancelled (stale scope request) -------------------------
  perform pg_temp.as_user(alex);
  j8 := pg_temp.book('one_time', 'standard', far_slot + interval '2 days');
  select deposit_amount, estimated_price into dep, price from jobs where id = j8;
  perform pg_temp.as_user(owner_id);
  perform assign_job(j8, casey);
  perform pg_temp.as_user(casey);
  perform start_job(j8);
  adj := request_scope_adjustment(j8, price + 150, 300, 'extra mess');
  assert (select status = 'scope_adjustment_pending' from jobs where id = j8) and dep > 0;
  perform pg_temp.take();
  perform pg_temp.as_user(owner_id);
  res := owner_cancel_job(j8, true, 'Customer asked by phone');
  assert pg_temp.sudo_int(format('select count(*) from public.scope_adjustments where id = %L and status = ''rejected'' and responded_at = now()', adj)) = 1,
    'cancelling closes the pending scope request';
  got := pg_temp.take();
  assert got = array['alex:job_cancelled:' || all_ch, 'casey:job_cancelled:' || all_ch], format('cancel with a pending scope request: %s', got); -- no scope_answered
  perform pg_temp.as_user(alex);
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, false)', adj), 'This request is no longer open');
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, true)', adj), 'This request is no longer open');
  -- Even a request that is somehow still pending cannot move a job that is not waiting for it.
  perform pg_temp.sudo(format('update public.scope_adjustments set status = ''pending'', responded_at = null where id = %L', adj));
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, false)', adj), 'This request is no longer open');
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, true)', adj), 'This request is no longer open');
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, true)', gen_random_uuid()), 'Adjustment not found');
  perform pg_temp.as_user(maria);
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, true)', adj), 'Not your job');
  perform pg_temp.as_user(alex);
  assert (select status = 'cancelled' and cancelled_at is not null and estimated_price = price from jobs where id = j8), 'a cancelled job was resurrected';
  assert (select sum(amount) = 0 and count(*) = 2 from payments where job_id = j8)
     and (select sum(amount) = dep from payments where job_id = j8 and kind = 'deposit')
     and (select sum(amount) = -dep from payments where job_id = j8 and kind = 'refund'), 'deposit and refund must net to zero';
  assert pg_temp.take() = '{}', 'a refused answer notified somebody';
  -- Any other way a job becomes cancelled closes its requests too (here: the SQL editor, with
  -- nobody signed in, which is also what a cron job looks like). Nobody is said to have cancelled.
  perform pg_temp.as_user(alex);
  j9 := pg_temp.book('one_time', 'standard', far_slot + interval '3 days');
  perform pg_temp.as_user(owner_id);
  perform assign_job(j9, casey);
  perform pg_temp.as_user(casey);
  adj := request_scope_adjustment(j9, price + 20, 200, 'pet hair');
  perform pg_temp.take();
  perform pg_temp.as_nobody();
  perform pg_temp.sudo(format('update public.jobs set status = ''cancelled'', cancelled_at = now() where id = %L', j9));
  assert pg_temp.sudo_int(format('select count(*) from public.scope_adjustments where id = %L and status = ''rejected''', adj)) = 1, 'the trigger covers every path to cancelled';
  got := pg_temp.take();
  assert got = array['alex:job_cancelled:' || all_ch, 'casey:job_cancelled:' || all_ch, 'owner:job_cancelled:' || all_ch], format('cancelled by nobody: %s', got);
  assert (select body = 'This clean was cancelled.' from seen where kind = 'job_cancelled' and user_id = owner_id and job_id = j9),
    'nobody signed in: the owner is not told the customer cancelled';
  assert (select count(*) from seen where job_id = j9 and kind = 'job_cancelled' and body ~* 'alex') = 0, 'a system cancellation named the customer';
  -- An open request is still answered normally, exactly once.
  perform pg_temp.as_user(alex);
  j9 := pg_temp.book('one_time', 'standard', far_slot + interval '4 days');
  perform pg_temp.as_user(owner_id);
  perform assign_job(j9, casey);
  perform pg_temp.as_user(casey);
  adj := request_scope_adjustment(j9, price + 20, 200, 'pet hair');
  perform pg_temp.as_user(alex);
  perform respond_scope_adjustment(adj, true);
  assert (select status = 'accepted' and estimated_price = price + 20 from jobs where id = j9), 'approving still applies the change';
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, false)', adj), 'This request is no longer open');
  perform confirm_cancellation(j9, 'done testing', true);
  perform pg_temp.take();

  -- ---- Flooding: one notification per person, job and kind in ten minutes --------------
  perform pg_temp.as_user(alex);
  j9 := pg_temp.book('one_time', 'standard', far_slot);
  perform pg_temp.as_user(jordan);
  perform accept_job(j9);
  perform pg_temp.take();
  for n in 1..5 loop
    perform release_job(j9);
    perform accept_job(j9);
  end loop;
  got := pg_temp.take();
  assert got = array['alex:crew_assigned:' || all_ch, 'alex:crew_changed:' || all_ch, 'casey:job_available:inapp+push', 'owner:job_released:' || all_ch],
    format('5 release / claim cycles: %s', got);
  perform pg_temp.as_user(alex);
  for n in 1..20 loop
    perform reschedule_job(j9, far_slot + make_interval(days => n), far_slot + make_interval(days => n, hours => 3));
  end loop;
  got := pg_temp.peek();
  assert got = array['jordan:job_rescheduled:' || all_ch, 'owner:job_rescheduled:' || all_ch], format('20 reschedules: %s', got);
  assert pg_temp.sudo_int(format('select count(*) from public.notifications where kind = ''job_rescheduled'' and body like %L',
           '%' || to_char((far_slot + interval '20 days') at time zone 'America/Detroit', 'Dy, Mon FMDD "at" FMHH12:MI AM') || '%')) = 2, 'the one notification carries the latest time';
  -- A repeat puts the one notification back on top, unread, but does not send it again.
  perform pg_temp.sudo('update public.notifications set read_at = now(), delivered_at = now(), created_at = now() - interval ''5 minutes'' where kind = ''job_rescheduled''');
  perform reschedule_job(j9, far_slot + interval '21 days', far_slot + interval '21 days 3 hours');
  assert pg_temp.sudo_int('select count(*) from public.notifications where kind = ''job_rescheduled'' and read_at is null and delivered_at is not null and created_at = now()') = 2
     and cardinality(pg_temp.peek()) = 2, 'a repeat refreshes the existing row';
  -- After ten minutes the next change is told again.
  perform pg_temp.sudo('update public.notifications set created_at = now() - interval ''11 minutes'' where true');
  perform reschedule_job(j9, far_slot + interval '2 days', far_slot + interval '2 days 3 hours');
  assert cardinality(pg_temp.take()) = 4, 'the limit is ten minutes';
  -- The events nobody may miss are never limited; everything else is, per person, job and kind.
  perform pg_temp.sudo(format('select public.notify(%1$L, k, ''t'', ''b'', %2$L), public.notify(%1$L, k, ''t'', ''b2'', %2$L)
    from unnest(array[''job_completed'', ''job_paid_out'', ''job_cancelled'', ''review_ready'', ''touch_up_requested'', ''new_message'',
                      ''job_rescheduled'', ''job_available'', ''crew_changed'', ''scope_requested'']) k', alex, j9));
  perform pg_temp.sudo(format('select public.notify(%L, ''job_rescheduled'', ''t'', ''b'', %L)', sam, j9));
  assert pg_temp.sudo_int('select count(*) from public.notifications') = 6 * 2 + 4 + 1, 'exempt kinds are written every time';
  assert pg_temp.sudo_int('select count(*) from public.notifications where kind in (''job_rescheduled'', ''job_available'', ''crew_changed'', ''scope_requested'') and body = ''b2''') = 4;
  perform pg_temp.sudo('delete from public.notifications where true');
  perform confirm_cancellation(j9, 'done testing', true);
  perform pg_temp.take();
  perform pg_temp.as_user(owner_id);

  -- ---- Owner notes -------------------------------------------------------------------
  perform pg_temp.fails(format('select public.set_owner_note(%L, ''x'')', gen_random_uuid()), 'Job not found');
  perform pg_temp.fails(format('select public.set_owner_note(%L, repeat(''x'', 2001))', j_dev), 'Notes are limited to 2000 characters');
  perform set_owner_note(j_dev, repeat('x', 2000));
  perform set_owner_note(j_dev, E'  Prefers texts \n');
  assert (select note = 'Prefers texts' and updated_at = now() from job_owner_notes where job_id = j_dev), 'owner note is trimmed and replaced';
  assert (select count(*) from job_owner_notes) = 3;
  foreach uid in array array[alex, jordan, casey, '44444444-4444-4444-8444-444444444444'::uuid] loop
    perform pg_temp.as_user(uid);
    assert (select count(*) from job_owner_notes) = 0, 'only the owner reads owner notes';
  end loop;
  perform pg_temp.as_user(owner_id);
  perform set_owner_note(j_dev, '   ');
  assert not exists (select 1 from job_owner_notes where job_id = j_dev), 'an empty note deletes the row';
  perform set_owner_note(j_dev, null);
  assert pg_temp.take() = '{}', 'owner notes notify nobody';

  -- ---- Visit preference ---------------------------------------------------------------
  perform pg_temp.as_user(maria); -- a customer without a subscription
  perform pg_temp.fails('select public.set_visit_preference(2::smallint, ''morning'', false)', 'This needs an active subscription');
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails('select public.set_visit_preference(2::smallint, ''morning'', false)', 'This needs an active subscription');
  perform pg_temp.as_user(owner_id);
  perform pg_temp.fails('select public.set_visit_preference(2::smallint, ''morning'', false)', 'This needs an active subscription');
  perform pg_temp.as_user(alex);
  perform pg_temp.fails('select public.set_visit_preference(7::smallint, ''morning'', false)', 'Choose a day of the week');
  perform pg_temp.fails('select public.set_visit_preference((-1)::smallint, ''morning'', false)', 'Choose a day of the week');
  perform pg_temp.fails('select public.set_visit_preference(2::smallint, ''night'', false)', 'Choose a time of day');
  perform pg_temp.fails('select public.set_visit_preference(2::smallint, '''', false)', 'Choose a time of day');
  assert (select visit_weekday = 2 and visit_window = 'morning' and not recurring_paused from profiles where id = alex), 'a refused preference changed something';
  foreach s in array array['morning', 'midday', 'afternoon', 'evening'] loop
    perform set_visit_preference(0::smallint, s, false);
    perform set_visit_preference(6::smallint, s, false);
  end loop;
  perform set_visit_preference(4::smallint, 'evening', true);
  assert (select visit_weekday = 4 and visit_window = 'evening' and recurring_paused from profiles where id = alex), 'the preference is stored';
  perform set_visit_preference(null, null, false); -- resume: nulls keep the stored day and window
  assert (select visit_weekday = 4 and visit_window = 'evening' and not recurring_paused from profiles where id = alex), 'resuming keeps the preference';
  perform set_visit_preference(null, null, true);  -- paused for the recurring section below
  -- The two delivery switches are plain self-service columns.
  update profiles set notify_email = false, notify_push = false where id = alex;
  assert (select not notify_email and not notify_push from profiles where id = alex);
  update profiles set notify_email = false where id = maria;
  get diagnostics n = row_count;
  assert n = 0, 'a user changed somebody else''s notification settings';
  update profiles set notify_email = true, notify_push = true where id = alex;

  -- ---- Push subscriptions --------------------------------------------------------------
  perform pg_temp.as_user(maria);
  perform pg_temp.fails('select public.save_push_subscription(''http://push.example/a'', ''k'', ''a'')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(''javascript:alert(1)'', ''k'', ''a'')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(null, ''k'', ''a'')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/a'', null, ''a'')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/a'', ''k'', '''')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/'' || repeat(''a'', 2000), ''k'', ''a'')', 'Invalid push subscription');
  -- Only real push services: https, no user info, no other port, no IP literal, no look-alikes.
  foreach s in array array[
    'https://push.example/a', 'https://evil.example/fcm.googleapis.com', 'https://169.254.169.254/latest/meta-data',
    'https://localhost:6379/', 'https://[::1]/x', 'https://127.0.0.1/x', 'https://2130706433/x',
    'https://fcm.googleapis.com@evil.example/x', 'https://user:pw@fcm.googleapis.com/x', 'https://evil.example\@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com:80/x', 'https://fcm.googleapis.com:/x', 'https://fcm.googleapis.com./x',
    'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x', 'https://googleapis.com/x',
    'https://push.apple.com/x', 'https://evilpush.apple.com/x', 'https://a.push.apple.com.evil.example/x', 'https://notify.windows.com/x',
    'https://fcm.googleapis.com%2eevil.example/x', 'https://fcm.googleapis.com /x', 'HTTPS://fcm.googleapis.com/x', 'https:///x', 'https://',
    'https://fcm.googleapis.com/' || repeat('a', 1000)]
  loop
    perform pg_temp.fails(format('select public.save_push_subscription(%L, ''k'', ''a'')', s), 'Invalid push subscription');
  end loop;
  perform pg_temp.fails(E'select public.save_push_subscription(E''https://fcm.googleapis.com/a\nb'', ''k'', ''a'')', 'Invalid push subscription');
  assert pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 0, 'a refused subscription was stored';
  foreach s in array array[
    'https://fcm.googleapis.com:443/fcm/send/p1', 'https://FCM.googleapis.com/fcm/send/p2', 'https://updates.push.services.mozilla.com/wpush/v2/p3',
    'https://web.push.apple.com/p4', 'https://api.sandbox.push.apple.com/p5', 'https://wns2-by3p.notify.windows.com/w/?token=p6',
    'https://fcm.googleapis.com/' || repeat('a', 973)]
  loop
    perform save_push_subscription(s, 'k', 'a');
    perform delete_push_subscription(s);
  end loop;
  assert pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 0;
  perform save_push_subscription('https://fcm.googleapis.com/fcm/send/shared', 'key-maria', 'auth-maria');
  perform save_push_subscription('https://fcm.googleapis.com/fcm/send/shared', 'key-maria-2', 'auth-maria-2');
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L and p256dh = ''key-maria-2'' and auth = ''auth-maria-2''', maria)) = 1
     and pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 1, 'saving the same endpoint again updates it';
  perform pg_temp.as_user(alex);
  perform delete_push_subscription('https://fcm.googleapis.com/fcm/send/shared'); -- not Alex's: nothing happens
  assert pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 1, 'a user deleted somebody else''s subscription';
  -- Knowing somebody's endpoint is not enough to take it over or re-key it.
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/shared'', ''key-alex'', ''auth-alex'')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/shared'', ''key-maria-2'', ''auth-alex'')', 'Invalid push subscription');
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/shared'', ''key-alex'', ''auth-maria-2'')', 'Invalid push subscription');
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L and p256dh = ''key-maria-2'' and auth = ''auth-maria-2''', maria)) = 1
     and pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 1, 'a refused take-over changed the subscription';
  perform save_push_subscription('https://fcm.googleapis.com/fcm/send/shared', 'key-maria-2', 'auth-maria-2'); -- same browser (same keys), new sign-in
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L and p256dh = ''key-maria-2''', alex)) = 1
     and pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 1, 'the same browser moves its subscription to whoever signs in';
  for n in 1..9 loop
    perform save_push_subscription('https://fcm.googleapis.com/fcm/send/alex-' || n, 'k' || n, 'a' || n);
  end loop;
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L', alex)) = 10, 'ten devices are allowed';
  perform pg_temp.sudo('update public.push_subscriptions set created_at = now() - interval ''30 days'' where endpoint = ''https://fcm.googleapis.com/fcm/send/alex-3''');
  perform save_push_subscription('https://fcm.googleapis.com/fcm/send/alex-2', 'k2b', 'a2b'); -- a known endpoint is not an eleventh device
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L', alex)) = 10
     and pg_temp.sudo_int('select count(*) from public.push_subscriptions where endpoint = ''https://fcm.googleapis.com/fcm/send/alex-3''') = 1;
  perform save_push_subscription('https://fcm.googleapis.com/fcm/send/alex-11', 'k11', 'a11');
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L', alex)) = 10, 'never more than ten devices per person';
  assert pg_temp.sudo_int('select count(*) from public.push_subscriptions where endpoint = ''https://fcm.googleapis.com/fcm/send/alex-3''') = 0
     and pg_temp.sudo_int('select count(*) from public.push_subscriptions where endpoint = ''https://fcm.googleapis.com/fcm/send/alex-11''') = 1, 'the oldest device gives way';
  perform pg_temp.as_user(maria);
  perform save_push_subscription('https://fcm.googleapis.com/fcm/send/maria', 'k', 'a');
  assert pg_temp.sudo_int('select count(*) from public.push_subscriptions') = 11, 'the limit is per person';
  perform pg_temp.as_user(alex);
  perform delete_push_subscription('https://fcm.googleapis.com/fcm/send/alex-11');
  perform delete_push_subscription('https://fcm.googleapis.com/fcm/send/none');
  assert pg_temp.sudo_int(format('select count(*) from public.push_subscriptions where user_id = %L', alex)) = 9, 'a user deletes their own subscription';
  perform pg_temp.fails('delete from public.push_subscriptions where true', 'permission denied for table push_subscriptions');
  perform pg_temp.fails('insert into public.push_subscriptions (user_id, endpoint, p256dh, auth) values (auth.uid(), ''https://x.example/1'', ''k'', ''a'')',
    'permission denied for table push_subscriptions');
  assert pg_temp.take() = '{}';
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Recurring visits
-- ---------------------------------------------------------------------------
set local role authenticated;
do $$
declare
  tz constant text := 'America/Detroit';
  today date := (now() at time zone 'America/Detroit')::date;
  owner_id uuid := '66666666-6666-4666-8666-666666666666';
  ess uuid := '9a000000-0000-4000-8000-000000000004';
  plu uuid := '9a000000-0000-4000-8000-000000000005';
  pre uuid := '9a000000-0000-4000-8000-000000000006';
  far uuid := '9a000000-0000-4000-8000-000000000007';
  nobase uuid := '9a000000-0000-4000-8000-000000000008';
  paused uuid := '9a000000-0000-4000-8000-000000000009';
  nopref uuid := '9a000000-0000-4000-8000-00000000000a';
  edgein uuid := '9a000000-0000-4000-8000-00000000000b';
  edgeout uuid := '9a000000-0000-4000-8000-00000000000c';
  pendingbase uuid := '9a000000-0000-4000-8000-00000000000d';
  all_ch constant text := 'inapp+push+email';
  c record; j jobs%rowtype; q jsonb; d date; got text[]; expected text[]; n int; base_job uuid; next_d date;
begin
  perform pg_temp.as_user(owner_id);
  n := generate_recurring_now();
  assert n = 4, format('first run must create exactly four visits, created %s', n);
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select count(*) from public.jobs where auto_generated') = 4;
  assert pg_temp.sudo_int(format('select count(*) from public.jobs where auto_generated and customer_id in (%L, %L, %L, %L)', ess, plu, pre, edgein)) = 4,
    'visits were created for the wrong customers';

  -- Each customer hears about their visit; every active cleaner and the owner about each job.
  got := pg_temp.take();
  expected := array(select x from unnest(array[
      'ess:visit_scheduled:' || all_ch, 'plu:visit_scheduled:' || all_ch, 'pre:visit_scheduled:' || all_ch, 'edgein:visit_scheduled:' || all_ch]
      || array_fill('casey:job_available:inapp+push'::text, array[4]) || array_fill('jordan:job_available:inapp+push'::text, array[4])
      || array_fill(('owner:job_booked:' || all_ch)::text, array[4])) x order by split_part(x, ':', 1), split_part(x, ':', 2));
  assert got = expected, format('recurring notifications: %s', got);

  perform pg_temp.as_user(owner_id);
  for c in select * from (values
      (ess, 28, 25, 3, 'morning', time '08:00', time '11:00', 'essential'),
      (plu, 14, 10, 0, 'midday', time '11:00', time '14:00', 'plus'),
      (pre, 7, 1, 6, 'afternoon', time '14:00', time '17:00', 'premium'),
      (edgein, 14, 3, (extract(dow from today + 11)::int + 3) % 7, 'evening', time '17:00', time '20:00', 'plus')
    ) as t(id, cadence, days_ago, weekday, win, t_from, t_to, plan)
  loop
    -- The rule, spelled out independently of next_visit_date().
    d := greatest(today - c.days_ago + c.cadence, today + 3);
    while extract(dow from d)::int <> c.weekday loop d := d + 1; end loop;
    assert d <= today + 14;
    select * into strict j from jobs where customer_id = c.id and auto_generated;
    assert (j.scheduled_window at time zone tz)::date = d, format('%s plan: expected %s, got %s', c.plan, d, j.scheduled_window at time zone tz);
    assert extract(dow from j.scheduled_window at time zone tz)::int = c.weekday, 'the visit is on the preferred weekday';
    assert (j.scheduled_window at time zone tz)::time = c.t_from and (j.scheduled_end at time zone tz)::time = c.t_to
       and (j.scheduled_end at time zone tz)::date = d, format('%s window must be %s–%s America/Detroit', c.win, c.t_from, c.t_to);
    assert j.status = 'open' and j.crew_id is null and j.booking_type = 'subscription_maintenance' and j.service_tier = 'standard'
       and j.plan_id = c.plan and j.credits_redeemed = 0, 'recurring job basics';
    assert j.address = '77 Garnet Court, Ypsilanti, MI' and j.lat = 42.2437 and j.lng = -83.6143 and j.sqft = 1400 and j.bedrooms = 3
       and j.bathrooms = 2 and j.flooring = '{hardwood,tile}', 'address, coordinates and home details come from the profile';
    q := pg_temp.sudo_text(format('select public.compute_quote(''subscription_maintenance'', ''standard'', 1400, 3, 2, ''{hardwood,tile}'', ''light'', 42.2437, -83.6143, null, %L)::text', c.plan))::jsonb;
    assert j.estimated_price = (q ->> 'total')::numeric and j.deposit_amount = (q ->> 'deposit')::numeric and j.estimated_price > 0
       and j.crew_payout = (q ->> 'crew_payout')::numeric and j.clean_subtotal = (q ->> 'clean_subtotal')::numeric
       and j.hub_id = 'bbbbbbbb-0000-4000-8000-000000000001' and not j.rush and j.rush_fee = 0
       and (j.quote ->> 'plan_id') = c.plan and (j.quote ->> 'discount')::numeric > 0 and (j.quote ->> 'serviceable')::boolean,
      format('%s visit must be priced with the plan''s maintenance quote', c.plan);
    assert (select count(*) = 1 and sum(amount) = j.deposit_amount and bool_and(kind = 'deposit') and bool_and(customer_id = c.id)
            from payments where job_id = j.id), 'the deposit payment is recorded like a booking';
    assert (select jsonb_agg(jsonb_build_array(room_name, room_type, sort_order, customer_photo_url, checkpoints, customer_note,
                                               crew_before_photo_url, crew_after_photo_url, is_completed) order by sort_order)
            from job_rooms where job_id = j.id)
         = jsonb_build_array(
             jsonb_build_array('Kitchen', 'kitchen', 0, 'sb://job-photos/22222222-2222-4222-8222-222222222222/after/' || c.id || '.jpg',
                               room_checkpoints('kitchen', 'standard'), null, null, null, false),
             jsonb_build_array('Den', 'living', 1, 'sb://job-photos/' || c.id || '/rooms/d.jpg',
                               room_checkpoints('living', 'standard'), null, null, null, false)),
      'one room per baseline room: After photo first, customer photo as fallback, standard checkpoints';
  end loop;

  -- The customer sees the copied photos through the new job.
  perform pg_temp.as_user(ess);
  assert can_view_photo('22222222-2222-4222-8222-222222222222/after/' || ess || '.jpg') and can_view_photo(ess || '/rooms/d.jpg'), 'customer views the copied photos';
  assert (select count(*) from jobs where auto_generated) = 1 and (select count(*) from notifications where kind = 'visit_scheduled') = 0;

  -- Idempotent.
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0, 'a second run creates nothing';
  assert pg_temp.sudo_int('select count(*) from public.jobs where auto_generated') = 4 and pg_temp.take() = '{}';

  -- Each skipped customer becomes eligible when their one obstacle goes away. Being overdue
  -- (cleaned 40 days ago) their visit lands on the first preferred weekday from today + 3.
  d := today + 3;
  while extract(dow from d)::int <> 1 loop d := d + 1; end loop;
  perform pg_temp.sudo(format('update public.profiles set recurring_paused = false where id = %L', paused));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 1, 'paused was the only obstacle';
  assert pg_temp.sudo_int(format('select count(*) from public.jobs where auto_generated and customer_id = %L
      and (scheduled_window at time zone ''America/Detroit'')::date = %L', paused, d)) = 1, 'an overdue visit is at least 3 days out';
  perform pg_temp.sudo(format('update public.profiles set visit_weekday = 1 where id = %L', nopref));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0, 'a weekday without a window is not a preference';
  perform pg_temp.sudo(format('update public.profiles set visit_window = ''morning'' where id = %L', nopref));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 1, 'no preference was the only obstacle';
  perform pg_temp.sudo(format('update public.profiles set baseline_job_id = (select id from public.jobs where customer_id = %L and booking_type = ''baseline_deep'') where id = %L', nobase, nobase));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 1, 'no baseline was the only obstacle';
  perform pg_temp.sudo(format('update public.jobs set status = ''completed'' where customer_id = %L and booking_type = ''baseline_deep''', pendingbase));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 1, 'an unfinished baseline was the only obstacle';
  perform pg_temp.sudo(format('update public.profiles set lat = null where id = %L', far));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0, 'no coordinates: no visit';
  perform pg_temp.sudo(format('update public.profiles set lat = 42.2437, lng = -83.6143 where id = %L', far));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 1, 'the service area was the only obstacle';
  -- Otis is due on today + 15: outside the 14-day horizon, however often it runs.
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0
     and pg_temp.sudo_int(format('select count(*) from public.jobs where auto_generated and customer_id = %L', edgeout)) = 0, 'beyond 14 days nothing is created';
  assert pg_temp.sudo_int('select count(*) from public.jobs where auto_generated') = 9;
  perform pg_temp.take();

  -- An upcoming maintenance visit the customer booked themselves counts too.
  perform pg_temp.sudo(format('update public.jobs set auto_generated = false where customer_id = %L and booking_type = ''subscription_maintenance''', plu));
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0, 'an existing upcoming visit blocks a new one';
  -- Once that visit is done, the next one follows a cadence later (when inside the horizon).
  perform pg_temp.as_user(owner_id);
  select * into strict j from jobs where customer_id = pre and auto_generated;
  perform pg_temp.as_nobody();
  perform pg_temp.sudo(format('update public.jobs set status = ''completed'' where id = %L', j.id));
  next_d := (j.scheduled_window at time zone tz)::date + 7; -- same weekday, so no further shift
  n := pg_temp.sudo_int('select public.generate_recurring_visits()');
  if next_d <= today + 14 then
    assert n = 1 and pg_temp.sudo_int(format('select count(*) from public.jobs where auto_generated and customer_id = %L and status = ''open''
        and (scheduled_window at time zone ''America/Detroit'')::date = %L', pre, next_d)) = 1, 'the next weekly visit is 7 days after the last';
  else
    assert n = 0, 'the next weekly visit is still outside the horizon';
  end if;
  perform pg_temp.take();

  -- A cancelled visit keeps its place in the cadence: tomorrow's run must not book it again.
  perform pg_temp.as_user(owner_id);
  select * into strict j from jobs where customer_id = ess and auto_generated;
  perform pg_temp.as_user(ess);
  perform confirm_cancellation(j.id, 'Away that week', true);
  perform pg_temp.take();
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0, 'a cancelled visit was booked again';
  -- Pausing through the API stops generation for a customer who would otherwise be due.
  perform pg_temp.sudo(format('delete from public.jobs where customer_id = %L and auto_generated', paused));
  perform pg_temp.as_user(paused);
  perform set_visit_preference(null, null, true);
  perform pg_temp.as_nobody();
  assert pg_temp.sudo_int('select public.generate_recurring_visits()') = 0, 'a paused customer got a visit';
  perform pg_temp.as_user(paused);
  perform set_visit_preference(null, null, false);
  perform pg_temp.as_user(owner_id);
  assert generate_recurring_now() = 1, 'resuming brings the visit back';
  perform pg_temp.take();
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
  perform pg_temp.fails('select public.mark_notifications_read()', 'permission denied for function mark_notifications_read');
  perform pg_temp.fails('select public.save_push_subscription(''https://fcm.googleapis.com/fcm/send/x'', ''k'', ''a'')', 'permission denied for function save_push_subscription');
  perform pg_temp.fails('select public.delete_push_subscription(''https://fcm.googleapis.com/fcm/send/x'')', 'permission denied for function delete_push_subscription');
  perform pg_temp.fails('select public.release_job(gen_random_uuid())', 'permission denied for function release_job');
  perform pg_temp.fails('select public.set_visit_preference(1::smallint, ''morning'', false)', 'permission denied for function set_visit_preference');
  perform pg_temp.fails('select public.generate_recurring_now()', 'permission denied for function generate_recurring_now');
  perform pg_temp.fails('select public.generate_recurring_visits()', 'permission denied for function generate_recurring_visits');
  perform pg_temp.fails('select public.notify_due()', 'permission denied for function notify_due');
  perform pg_temp.fails('select private.kick_dispatch()', 'permission denied for schema private');
  foreach t in array array['notifications', 'push_subscriptions', 'job_owner_notes'] loop
    perform pg_temp.fails(format('select count(*) from public.%I', t), format('permission denied for table %s', t));
  end loop;
  perform pg_temp.fails('select count(*) from private.notify_config', 'permission denied for schema private');
end $$;
reset role;
select set_config('request.jwt.claims', '', true);

-- ---------------------------------------------------------------------------
-- Privileges, wording, robustness, delivery hand-off, go_live (as the database owner)
-- ---------------------------------------------------------------------------
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  jordan uuid := '22222222-2222-4222-8222-222222222222';
  maria uuid := '33333333-3333-4333-8333-333333333333';
  casey uuid := '9a000000-0000-4000-8000-000000000001';
  gone uuid := '9a000000-0000-4000-8000-00000000000f';
  boss uuid := '9a000000-0000-4000-8000-00000000000e';
  ess uuid := '9a000000-0000-4000-8000-000000000004';
  j_dev uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  app_fns text[] := array[
    'public.assign_job(uuid,uuid)', 'public.release_job(uuid)', 'public.list_assignable_crew()',
    'public.reschedule_job(uuid,timestamptz,timestamptz)', 'public.owner_cancel_job(uuid,boolean,text)',
    'public.report_no_show(uuid,text)', 'public.set_owner_note(uuid,text)',
    'public.set_visit_preference(smallint,text,boolean)', 'public.generate_recurring_now()',
    'public.mark_notifications_read(uuid[])', 'public.save_push_subscription(text,text,text)',
    'public.delete_push_subscription(text)',
    'public.respond_scope_adjustment(uuid,boolean)',
    'public.confirm_clean(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)'];
  internal_fns text[] := array[
    'public.notify(uuid,text,text,text,uuid,text[])', 'public.notify_due()', 'public.generate_recurring_visits()',
    'public.owner_close_job(uuid,boolean,text)', 'public.next_visit_date(date,integer,integer,date)',
    'public.notify_when(timestamptz)', 'public.notify_job_label(text,text)',
    'public.jobs_notify_insert()', 'public.jobs_notify_update()', 'public.scope_notify()', 'public.messages_notify()',
    'public.go_live(text)', 'public.reset_demo_seed()',
    'public.arrival_window_ok(timestamptz,timestamptz)', 'public.push_endpoint_allowed(text)', 'public.jobs_close_scope_requests()',
    'public.confirm_clean_base(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)',
    'private.set_notify_config(text,text)', 'private.kick_dispatch()', 'private.notifications_kick()', 'private.flush_notifications()'];
  f text; got text[]; n int; job uuid; v_job uuid; r record;
begin
  -- ---- Function privileges ---------------------------------------------------
  foreach f in array app_fns loop
    assert has_function_privilege('authenticated', f, 'execute'), format('%s must be executable by authenticated', f);
    assert not has_function_privilege('anon', f, 'execute'), format('%s must not be executable by anon', f);
  end loop;
  foreach f in array internal_fns loop
    assert not has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute'),
      format('%s is internal', f);
  end loop;
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
                 and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))
               order by 1);
  assert got = '{}', format('functions executable by PUBLIC: %s', got);
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute') order by 1);
  assert got = array['crew_invite_info(uuid)'], format('anon may execute only crew_invite_info, got %s', got);
  assert not has_schema_privilege('authenticated', 'private', 'usage') and not has_schema_privilege('anon', 'private', 'usage')
     and not has_schema_privilege('authenticated', 'private', 'create'), 'schema private is closed to the API roles';
  assert has_function_privilege('service_role', 'public.generate_recurring_visits()', 'execute'), 'the service role keeps internal functions';
  -- Every definer function pins its search_path.
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace) and p.prosecdef
                 and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%') order by 1);
  assert got = '{}', format('security definer functions without a search_path: %s', got);

  -- ---- Chat stays insert-only on three columns; the recurring job runs mid-morning ----
  assert (select array_agg(column_name::text order by column_name::text) from information_schema.column_privileges
          where table_schema = 'public' and table_name = 'messages' and grantee = 'authenticated' and privilege_type = 'INSERT')
         = array['content', 'job_id', 'sender_id'], 'messages insert columns';
  assert not has_table_privilege('authenticated', 'public.messages', 'update, delete'), 'messages cannot be edited';
  if to_regclass('cron.job') is not null then -- the local stub has no catalog; a real database does
    execute 'select count(*) from cron.job where jobname = ''clearsweep-recurring'' and schedule = ''0 15 * * *''' into n;
    assert n = 1, 'clearsweep-recurring runs once a day at 15:00 UTC';
    execute 'select count(*) from cron.job where jobname = ''clearsweep-recurring''' into n;
    assert n = 1, 'the 09:00 UTC job was replaced, not duplicated';
  end if;

  -- ---- Table privileges ------------------------------------------------------
  assert not has_table_privilege('authenticated', 'public.push_subscriptions', 'select, insert, update, delete')
     and not has_table_privilege('anon', 'public.push_subscriptions', 'select, insert, update, delete'), 'push_subscriptions has no API access';
  assert not has_any_column_privilege('authenticated', 'public.push_subscriptions', 'select, insert, update'), 'push_subscriptions has no column grants';
  assert has_table_privilege('service_role', 'public.push_subscriptions', 'select, delete')
     and has_table_privilege('service_role', 'public.notifications', 'select, update'), 'the dispatch route (service role) can do its work';
  assert has_table_privilege('authenticated', 'public.notifications', 'select') and has_table_privilege('authenticated', 'public.job_owner_notes', 'select')
     and not has_table_privilege('authenticated', 'public.notifications', 'insert, update, delete')
     and not has_table_privilege('authenticated', 'public.job_owner_notes', 'insert, update, delete')
     and not has_table_privilege('anon', 'public.notifications', 'select') and not has_table_privilege('anon', 'public.job_owner_notes', 'select'),
    'notifications and owner notes are select-only for signed-in users';
  assert not has_table_privilege('authenticated', 'private.notify_config', 'select') and not has_table_privilege('anon', 'private.notify_config', 'select'),
    'the dispatch secret is not readable';
  assert (select bool_and(relrowsecurity) from pg_class where oid in ('public.notifications'::regclass, 'public.push_subscriptions'::regclass, 'public.job_owner_notes'::regclass)),
    'RLS is on for the new tables';
  assert (select count(*) from pg_policies where schemaname = 'public' and tablename = 'push_subscriptions') = 0, 'push_subscriptions has no policy';
  assert (select array_agg(column_name::text order by column_name::text) from information_schema.column_privileges
          where table_schema = 'public' and table_name = 'profiles' and grantee = 'authenticated' and privilege_type = 'UPDATE')
         = array['address', 'crew_radius_miles', 'full_name', 'lat', 'lng', 'notify_email', 'notify_push', 'phone'], 'self-update columns';
  assert exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications'),
    'notifications is in the realtime publication';
  assert exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'notifications'
                 and indexdef like '%(user_id, created_at DESC)%'), 'index (user_id, created_at desc)';
  assert (select notify_email and notify_push and not recurring_paused and visit_weekday is null from profiles where id = boss), 'column defaults';

  -- ---- Wording: nothing private in any notification -----------------------------
  assert (select count(*) from seen) > 60, 'the wording checks need the notifications collected above';
  assert not exists (select 1 from seen where title is null or body is null or char_length(title) > 80 or char_length(body) > 240 or title = ''), 'title / body limits';
  select * into r from seen s where (s.title || ' ' || s.body) ~* '(zebra|7391|door code|quartz|garnet|918 |77 |lockbox|sticks)' limit 1;
  assert r is null, format('a notification leaked entry notes, a street address or chat text: %s', r);
  -- Customers never see money figures; cleaners see their payout only in job_paid_out.
  select * into r from seen s join profiles p on p.id = s.user_id
   where p.role = 'customer' and (s.title || ' ' || s.body) ~ '(\$|[0-9]+\.[0-9]{2})' limit 1;
  assert r is null, format('a customer notification carries an amount: %s', r);
  select * into r from seen s where s.kind <> 'job_paid_out' and (s.title || ' ' || s.body) ~ '(\$|[0-9]+\.[0-9]{2})' limit 1;
  assert r is null, format('an amount outside job_paid_out: %s', r);
  select * into r from seen s join jobs j on j.id = s.job_id join profiles p on p.id = s.user_id
   where p.role = 'customer' and j.crew_payout > 0 and position(trim(to_char(j.crew_payout, '999990.00')) in s.body) > 0 limit 1;
  assert r is null, format('a customer notification carries the payout: %s', r);
  assert (select array_agg(distinct kind order by kind) from seen where kind <> 'x') = array[
      'crew_assigned', 'crew_changed', 'job_assigned', 'job_available', 'job_booked', 'job_cancelled', 'job_completed', 'job_paid_out',
      'job_released', 'job_rescheduled', 'job_started', 'job_unassigned', 'new_message', 'review_ready', 'review_reminder',
      'scope_answered', 'scope_requested', 'touch_up_requested', 'visit_reminder', 'visit_scheduled'], 'every kind in the contract was exercised';

  -- ---- notify(): limits, and it never raises --------------------------------------
  perform public.notify(alex, 'probe', repeat('t', 200), repeat('b', 500), null);
  assert (select char_length(title) = 80 and char_length(body) = 240 and channels = '{inapp,push,email}' and job_id is null
                 and read_at is null and delivered_at is null and delivery_error is null
          from notifications where kind = 'probe'), 'notify trims to 80 / 240 and defaults to every channel';
  perform public.notify(gen_random_uuid(), 'probe', 't', 'b', null);          -- unknown person
  perform public.notify(alex, 'probe', 't', 'b', gen_random_uuid());          -- unknown job
  perform public.notify(alex, 'probe', 't', 'b', null, '{fax}');              -- unknown channel
  perform public.notify(null, 'probe', 't', 'b', null);
  assert (select count(*) from notifications where kind = 'probe') = 1, 'bad notify() input writes nothing and raises nothing';
  delete from notifications where kind = 'probe';

  -- ---- A broken notification never blocks the business action -------------------------
  alter table public.notifications add constraint zz_break check (kind = 'probe');
  perform pg_temp.as_user(maria); -- her seeded baseline booking was cancelled above
  set local role authenticated;
  perform set_config('client_min_messages', 'error', true);
  job := pg_temp.book('baseline_deep', 'deep', now() + interval '6 days');
  reset role;
  perform pg_temp.as_user('66666666-6666-4666-8666-666666666666');
  perform public.assign_job(job, casey);
  perform pg_temp.as_user(maria);
  set local role authenticated;
  insert into messages (job_id, sender_id, content) values (job, maria, 'hello');
  reset role;
  perform pg_temp.as_user('66666666-6666-4666-8666-666666666666');
  perform public.reschedule_job(job, now() + interval '7 days', now() + interval '7 days 3 hours');
  perform public.owner_cancel_job(job, true, 'x');
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' and crew_id = casey from jobs where id = job) and (select count(*) from notifications) = 0,
    'booking, assigning, rescheduling and cancelling must work while notifications fail';
  alter table public.notifications drop constraint zz_break;
  perform set_config('client_min_messages', 'notice', true);

  -- ---- Deleting a cleaner's account with an assigned job --------------------------------
  update profiles set crew_active = true where id = gone;
  perform pg_temp.as_user('66666666-6666-4666-8666-666666666666');
  perform public.assign_job(j_dev, gone);
  perform pg_temp.as_nobody();
  assert exists (select 1 from notifications where user_id = gone and kind = 'job_assigned');
  delete from auth.users where id = gone;
  assert not exists (select 1 from profiles where id = gone) and (select crew_id is null from jobs where id = j_dev)
     and not exists (select 1 from notifications where user_id = gone), 'deleting a cleaner must not be blocked by notifications';
  delete from notifications where true;

  -- ---- Delivery hand-off -----------------------------------------------------------------
  assert to_regnamespace('net') is null, 'this suite expects a database without pg_net';
  assert (select count(*) from private.notify_config) = 0, 'no dispatch config by default';
  assert not private.kick_dispatch() and not private.flush_notifications(), 'no config: nothing to do';
  perform public.notify(alex, 'probe', 't', 'b', null); -- the trigger is a no-op
  perform pg_temp.fails('select private.set_notify_config(''http://app.example/api/notify/dispatch'', ''0123456789abcdef'')', 'The dispatch URL must start with https://');
  perform pg_temp.fails('select private.set_notify_config(null, ''0123456789abcdef'')', 'The dispatch URL must start with https://');
  perform pg_temp.fails('select private.set_notify_config(''https://app.example/api/notify/dispatch'', ''short'')', 'Use a secret of at least 16 characters');
  perform pg_temp.fails('select private.set_notify_config(''https://app.example/api/notify/dispatch'', null)', 'Use a secret of at least 16 characters');
  perform private.set_notify_config('https://old.example/api/notify/dispatch', 'old-secret-0123456789');
  perform private.set_notify_config('https://app.example/api/notify/dispatch', 's3cret-0123456789abcdef');
  assert (select count(*) = 1 and min(dispatch_url) = 'https://app.example/api/notify/dispatch' and min(secret) = 's3cret-0123456789abcdef'
          from private.notify_config), 'set_notify_config keeps one row';
  -- Configured, but pg_net is not installed: still a no-op, and nothing fails.
  assert not private.kick_dispatch(), 'without the net schema nothing is posted';
  perform public.notify(alex, 'probe', 't', 'b', null);
  assert (select count(*) from notifications where kind = 'probe') = 2;

  -- With a stand-in for pg_net: one request per transaction, carrying the secret header.
  create schema net;
  create table net.calls (url text, headers jsonb, body jsonb);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
                                headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
  language plpgsql as $f$
  begin
    if url like '%boom%' then raise exception 'network down'; end if;
    insert into net.calls values (url, headers, body);
    return 1;
  end $f$;
  perform public.notify(alex, 'probe', 't', 'b', null);
  perform public.notify(jordan, 'probe', 't', 'b', null);
  assert (select count(*) = 1 and min(url) = 'https://app.example/api/notify/dispatch' and min(body::text) = '{}'
                 and min(headers ->> 'x-notify-secret') = 's3cret-0123456789abcdef'
          from net.calls), 'one dispatch request per transaction, with the secret header';
  perform set_config('clearsweep.dispatch_xid', '', true); -- pretend a new transaction started
  insert into notifications (user_id, kind, title, body, channels)
  select alex, 'probe', 't', 'b', '{inapp}' from generate_series(1, 3);
  assert (select count(*) from net.calls) = 2, 'statement-level: one request for a multi-row insert';
  -- The retry job: only while something from the last day has waited more than a minute.
  delete from net.calls where true;
  assert not private.flush_notifications(), 'fresh rows are not retried yet';
  assert (select count(*) from net.calls) = 0;
  update notifications set created_at = now() - interval '2 minutes' where kind = 'probe';
  assert private.flush_notifications(), 'undelivered rows older than a minute are retried';
  assert (select count(*) from net.calls) = 1, 'the retry posts once';
  update notifications set created_at = now() - interval '25 hours' where kind = 'probe';
  assert not private.flush_notifications(), 'rows older than a day are left alone';
  update notifications set created_at = now() - interval '2 minutes', delivered_at = now() where kind = 'probe';
  assert not private.flush_notifications(), 'nothing undelivered: nothing to retry';
  assert (select count(*) from net.calls) = 1;
  -- A failing request never fails the insert.
  perform private.set_notify_config('https://boom.example/api/notify/dispatch', 's3cret-0123456789abcdef');
  perform set_config('clearsweep.dispatch_xid', '', true);
  perform set_config('client_min_messages', 'error', true);
  perform public.notify(alex, 'probe-boom', 't', 'b', null);
  perform set_config('client_min_messages', 'notice', true);
  assert (select count(*) from notifications where kind = 'probe-boom') = 1 and (select count(*) from net.calls) = 1, 'a failed hand-off must not lose the notification';
  -- Switched off again.
  perform private.set_notify_config(null, null);
  perform set_config('clearsweep.dispatch_xid', '', true);
  perform public.notify(alex, 'probe', 't', 'b', null);
  assert (select count(*) from private.notify_config) = 0 and (select count(*) from net.calls) = 1, 'clearing the config stops the hand-off';
  drop schema net cascade;
  delete from notifications where true;

  -- ---- go_live clears notifications, push subscriptions and owner notes -------------------
  select id into strict v_job from jobs where customer_id = ess and booking_type = 'baseline_deep';
  insert into job_owner_notes (job_id, note) values (v_job, 'written by the demo owner');
  perform public.notify(ess, 'probe', 't', 'b', v_job);
  perform public.notify(casey, 'probe', 't', 'b', null);
  insert into push_subscriptions (user_id, endpoint, p256dh, auth) values
    (ess, 'https://fcm.googleapis.com/fcm/send/ess', 'k', 'a'),
    (boss, 'https://fcm.googleapis.com/fcm/send/boss-phone', 'kb', 'ab'),
    (boss, 'https://web.push.apple.com/boss-laptop', 'kb2', 'ab2');
  assert (select count(*) from notifications) = 2 and (select count(*) from push_subscriptions) >= 12 and (select count(*) from job_owner_notes) >= 1;
  perform public.go_live('boss17@example.invalid');
  assert (select live from app_settings where id = 1) and (select role = 'owner' from profiles where id = boss), 'go_live still switches over';
  assert (select count(*) from notifications) = 0, 'go_live must clear notifications';
  assert (select count(*) = 2 and bool_and(user_id = boss) and bool_and(p256dh in ('kb', 'kb2')) from push_subscriptions),
    'go_live must clear everybody''s push subscriptions except the new owner''s own';
  assert (select count(*) from job_owner_notes) = 0, 'go_live must clear owner notes';
  assert exists (select 1 from jobs where id = v_job) and (select visit_weekday = 3 and visit_window = 'morning' from profiles where id = ess),
    'go_live keeps real customers'' jobs and visit preferences';
  -- Repeating go_live in a live database must not wipe what real people have since received.
  perform public.notify(ess, 'probe', 't', 'b', v_job);
  perform public.go_live('boss17@example.invalid');
  assert (select count(*) from notifications) = 1, 'a repeated go_live deleted live notifications';
  perform pg_temp.as_user(boss);
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');
  perform pg_temp.as_nobody();
end $$;

rollback;
