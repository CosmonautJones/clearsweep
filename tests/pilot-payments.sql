-- Pilot payments (migration 20261201000019): payment modes, Stripe checkout sessions
-- (prepare / attach / finalize), payment tasks (claim / complete / retry schedule), refunds and
-- forfeits, recurring-visit deposits, owner tools, totals, privileges, reset_demo / go_live.
-- Run against a migrated disposable Supabase *demo* database with psql -v ON_ERROR_STOP=1.
-- No Stripe call is made anywhere: the functions under test are what the server routes call
-- after they have talked to Stripe.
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
create function pg_temp.get(p_k text) returns text language sql as $$ select v from ctx where k = p_k; $$;
create function pg_temp.getu(p_k text) returns uuid language sql as $$ select v::uuid from ctx where k = p_k; $$;

-- The confirm_clean arguments for a booking the customer has just been quoted, with consent.
create function pg_temp.payload(p_user uuid, p_type text, p_tier text, p_slot timestamptz,
                                p_sqft integer default 1200, p_plan text default null) returns jsonb
language plpgsql as $$
declare q jsonb; v_prev text := current_setting('request.jwt.claims', true);
begin
  perform pg_temp.as_user(p_user);
  q := public.quote_job(p_type, p_tier, p_sqft, 2, 1, '{}', 'moderate', 42.25, -83.6, p_slot, p_plan);
  perform set_config('request.jwt.claims', coalesce(v_prev, ''), true);
  return jsonb_build_object(
    'p_expected_total', q -> 'total', 'p_expected_deposit', q -> 'deposit', 'p_expected_cancel_hours', q -> 'cancel_free_hours',
    'p_booking_type', p_type, 'p_tier', p_tier, 'p_address', '918 Quartz Lane, Ypsilanti, MI', 'p_lat', 42.25, 'p_lng', -83.6,
    'p_sqft', p_sqft, 'p_bedrooms', 2, 'p_bathrooms', 1, 'p_flooring', '[]'::jsonb, 'p_condition', 'moderate',
    'p_scheduled_window', p_slot, 'p_scheduled_end', p_slot + interval '3 hours', 'p_layout_notes', null,
    'p_rooms', jsonb_build_array(jsonb_build_object('room_name', 'Kitchen', 'room_type', 'kitchen',
                 'customer_photo_url', 'sb://job-photos/' || p_user || '/rooms/k.jpg')),
    'p_plan', p_plan, 'consent', true);
end $$;

-- prepare -> attach -> finalize for exactly the deposit, as the routes would. Returns the job.
create function pg_temp.checkout(p_user uuid, p_type text, p_tier text, p_slot timestamptz, p_intent text,
                                 p_sqft integer default 1200, p_plan text default null) returns uuid
language plpgsql as $$
declare req uuid := gen_random_uuid(); r jsonb; f jsonb;
begin
  r := public.pay_prepare_checkout(p_user, req, pg_temp.payload(p_user, p_type, p_tier, p_slot, p_sqft, p_plan));
  perform public.pay_attach_checkout_intent(req, p_user, p_intent,
    coalesce(r ->> 'stripe_customer_id', 'cus_' || replace(p_user::text, '-', '')));
  f := public.pay_finalize_checkout(req, p_intent, (r ->> 'deposit_cents')::integer, 'visa', '4242');
  if f ->> 'status' <> 'booked' then raise exception 'checkout helper: %', f; end if;
  return (f ->> 'job_id')::uuid;
end $$;

-- Puts a job in front of the customer for review (the crew side is covered by other suites).
create function pg_temp.to_review(p_job uuid) returns void language sql as $$
  update public.jobs set crew_id = '9b000000-0000-4000-8000-000000000003', status = 'pending_review',
    accepted_at = now(), started_at = now(), submitted_at = now(), auto_approve_at = now() + interval '2 hours'
  where id = p_job;
$$;

create function pg_temp.task(p_job uuid, p_kind text) returns public.payment_tasks language sql as $$
  select * from public.payment_tasks where job_id = p_job and kind = p_kind order by created_at desc, id limit 1;
$$;
-- Claims every due task and returns the one for this job and kind.
create function pg_temp.claim(p_job uuid, p_kind text) returns jsonb language sql as $$
  select c from public.pay_claim_payment_tasks(20) c where c ->> 'job_id' = p_job::text and c ->> 'kind' = p_kind;
$$;
create function pg_temp.notified(p_user uuid, p_kind text, p_job uuid) returns bigint language sql as $$
  select count(*) from public.notifications
  where user_id = p_user and kind = p_kind and job_id is not distinct from p_job;
$$;

-- An active subscriber with a completed baseline p_days_ago and one room.
create function pg_temp.mk_subscriber(p_id uuid, p_days_ago int) returns uuid language plpgsql as $$
declare
  today date := (now() at time zone 'America/Detroit')::date;
  w timestamptz := ((today - p_days_ago) + time '09:00') at time zone 'America/Detroit';
  j uuid;
begin
  insert into public.jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, lat, lng, sqft, bedrooms, bathrooms, flooring, condition, plan_id, completed_at)
  values (p_id, 'completed', 'baseline_deep', 'deep', w, w + interval '5 hours',
    '77 Garnet Court, Ypsilanti, MI', 42.2437, -83.6143, 1400, 3, 2, '{}', 'moderate', 'essential', w + interval '6 hours')
  returning id into j;
  insert into public.job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_photo_url, is_completed)
  values (j, 'Kitchen', 0, 'kitchen', public.room_checkpoints('kitchen', 'deep'), 'sb://job-photos/' || p_id || '/rooms/k.jpg', true);
  update public.profiles set subscription_status = 'active', subscription_plan = 'essential', baseline_job_id = j,
    address = '77 Garnet Court, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    home_sqft = 1400, home_bedrooms = 3, home_bathrooms = 2, home_flooring = '{}',
    visit_weekday = 2, visit_window = 'morning'
  where id = p_id;
  return j;
end $$;

-- ---------------------------------------------------------------------------
-- Fixtures (as the database owner)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('9b000000-0000-4000-8000-000000000001', 'cara@example.invalid', now(), '{"full_name":"Cara Customer"}'),
  ('9b000000-0000-4000-8000-000000000002', 'dan@example.invalid', now(), '{"full_name":"Dan Other"}'),
  ('9b000000-0000-4000-8000-000000000003', 'cleo@example.invalid', now(), '{"full_name":"Cleo Crew"}'),
  ('9b000000-0000-4000-8000-000000000004', 'sue@example.invalid', now(), '{"full_name":"Sue Subscriber"}'),
  ('9b000000-0000-4000-8000-000000000005', 'nik@example.invalid', now(), '{"full_name":"Nik Nocard"}'),
  ('9b000000-0000-4000-8000-000000000006', 'vic@example.invalid', now(), '{"full_name":"Vic Visit"}'),
  ('9b000000-0000-4000-8000-000000000007', 'boss19@example.invalid', now(), '{"full_name":"Real Owner"}'),
  ('9b000000-0000-4000-8000-000000000008', 'eve@example.invalid', now(), '{"full_name":"Eve Early"}'),
  ('9b000000-0000-4000-8000-000000000009', 'fay@example.invalid', now(), '{"full_name":"Fay Far"}'),
  ('9b000000-0000-4000-8000-00000000000a', 'gil@example.invalid', now(), '{"full_name":"Gil Gone"}'),
  ('9b000000-0000-4000-8000-00000000000b', 'hal@example.invalid', now(), '{"full_name":"Hal Leaving"}'),
  ('9b000000-0000-4000-8000-00000000000c', 'ida@example.invalid', now(), '{"full_name":"Ida Paid"}'),
  ('9b000000-0000-4000-8000-00000000000d', 'jon@example.invalid', now(), '{"full_name":"Jon Visit"}'),
  ('9b000000-0000-4000-8000-00000000000e', 'kim@example.invalid', now(), '{"full_name":"Kim Visit"}'),
  ('9b000000-0000-4000-8000-00000000000f', 'lee@example.invalid', now(), '{"full_name":"Lee Late"}'),
  ('9b000000-0000-4000-8000-000000000010', 'mia@example.invalid', now(), '{"full_name":"Mia Moved"}'),
  ('9b000000-0000-4000-8000-000000000011', 'ned@example.invalid', now(), '{"full_name":"Ned Unknown"}'),
  ('9b000000-0000-4000-8000-000000000012', 'oda@example.invalid', now(), '{"full_name":"Oda Unknown"}'),
  ('9b000000-0000-4000-8000-000000000013', 'pam@example.invalid', now(), '{"full_name":"Pam Declined"}'),
  ('9b000000-0000-4000-8000-000000000014', 'quin@example.invalid', now(), '{"full_name":"Quin Gone"}');
insert into storage.objects (bucket_id, name)
select 'job-photos', u.id || '/rooms/k.jpg' from auth.users u where u.id::text like '9b000000-%';
update hubs set active = false where id <> 'bbbbbbbb-0000-4000-8000-000000000001';

-- ---------------------------------------------------------------------------
-- 1. Simulated mode (the public demo): nothing changed
-- ---------------------------------------------------------------------------
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  sam uuid := '77777777-7777-4777-8777-777777777777';
  owner uuid := '66666666-6666-4666-8666-666666666666';
  slot timestamptz := date_trunc('hour', now()) + interval '6 days';
  q jsonb; j uuid; j2 uuid; r jsonb; o jsonb; n int;
begin
  assert (select payments_mode = 'simulated' and not live from app_settings where id = 1), 'a database starts simulated';
  -- Real cards need a live database: by the function and by the table itself.
  perform pg_temp.fails($q$select private.set_payments_mode('stripe')$q$, 'Run go_live() before switching on real payments');
  perform pg_temp.fails($q$select private.set_payments_mode('live')$q$, 'Choose simulated or stripe');
  begin
    update app_settings set payments_mode = 'stripe' where id = 1;
    raise exception 'stripe mode was allowed in a demo database';
  exception when check_violation then null;
  end;
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', sam, '{}'),
    'Online payment is not available');

  -- The demo checkout books exactly as before.
  perform pg_temp.as_user(sam);
  q := public.quote_job('baseline_deep', 'deep', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, slot, null);
  j := public.confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric,
    (q ->> 'cancel_free_hours')::numeric, 'baseline_deep', 'deep', '918 Quartz Lane, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1,
    '{}', 'moderate', slot, slot + interval '3 hours', null,
    '[{"room_name":"Kitchen","room_type":"kitchen","customer_photo_url":"/demo/rooms/kitchen-dirty.svg"}]', null);
  assert (select payments_mode = 'simulated' and deposit_status is null and balance_status is null from jobs where id = j);
  assert (select count(*) = 1 and bool_and(status = 'succeeded' and kind = 'deposit' and amount = (q ->> 'deposit')::numeric
                                           and stripe_payment_intent_id is null and method_label = 'Test Visa •••• 4242')
          from payments where job_id = j), 'simulated deposit is written at once, as before';
  -- Approval writes the balance directly.
  perform pg_temp.to_review(j);
  r := public.review_job(j, true);
  assert (r ->> 'balance_charged')::numeric = (q ->> 'total')::numeric - (q ->> 'deposit')::numeric;
  assert (select count(*) = 1 and bool_and(status = 'succeeded' and amount = (q ->> 'total')::numeric - (q ->> 'deposit')::numeric)
          from payments where job_id = j and kind = 'balance'), 'simulated balance is written at once';
  assert (select status = 'completed' and balance_status is null from jobs where id = j);
  -- Cancellation writes the refund row directly.
  q := public.quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, slot, null);
  j2 := public.confirm_clean(gen_random_uuid(), (q ->> 'total')::numeric, (q ->> 'deposit')::numeric,
    (q ->> 'cancel_free_hours')::numeric, 'one_time', 'standard', '918 Quartz Lane, Ypsilanti, MI', 42.25, -83.6, 1200, 2, 1,
    '{}', 'moderate', slot, slot + interval '3 hours', null,
    '[{"room_name":"Kitchen","room_type":"kitchen","customer_photo_url":"/demo/rooms/kitchen-dirty.svg"}]', null);
  r := public.confirm_cancellation(j2, 'changed my mind', true);
  assert (r ->> 'refunded')::boolean;
  assert (select count(*) = 1 and bool_and(status = 'succeeded' and amount = -(q ->> 'deposit')::numeric)
          from payments where job_id = j2 and kind = 'refund'), 'simulated refund is written at once';
  perform pg_temp.as_nobody();
  assert (select count(*) from payment_tasks) = 0 and (select count(*) from checkout_sessions) = 0,
    'simulated mode never queues anything';
  -- Recurring visits in simulated mode: a paid deposit row, no task, no card needed.
  perform pg_temp.mk_subscriber('9b000000-0000-4000-8000-000000000008', 40);
  n := public.generate_recurring_visits();
  assert (select count(*) = 1 and bool_and(j.payments_mode = 'simulated' and j.deposit_status is null)
          from jobs j where j.customer_id = '9b000000-0000-4000-8000-000000000008' and j.auto_generated), 'simulated recurring visit';
  assert (select count(*) = 1 and bool_and(p.status = 'succeeded') from payments p join jobs j on j.id = p.job_id
          where j.customer_id = '9b000000-0000-4000-8000-000000000008' and j.auto_generated and p.kind = 'deposit');
  assert (select count(*) from payment_tasks) = 0 and (select count(*) from notifications where kind = 'card_needed') = 0;

  -- The owner overview keeps its keys and gains the money that actually arrived.
  perform pg_temp.as_user(owner);
  o := public.owner_overview();
  assert o ?& array['by_status', 'revenue_completed', 'cleaner_payouts', 'travel_fees', 'deposits_held', 'pipeline_value',
                    'subscribers', 'new_clients_pending_baseline', 'avg_distance_miles', 'outside_free_radius', 'demand'],
    'owner_overview lost a key';
  assert o - array['payments_mode', 'collected', 'unpaid_balances', 'unpaid', 'unpaid_detached', 'uncollected_forfeits',
                   'cancel_fees', 'tips_30d', 'ratings'] = public.owner_overview_base(), -- the last three: 20261204000022
    'the existing overview figures changed';
  assert o ->> 'payments_mode' = 'simulated' and (o ->> 'unpaid_balances')::numeric = 0 and o -> 'unpaid' = '[]'::jsonb;
  assert (o ->> 'collected')::numeric = (select sum(amount) from payments where kind in ('deposit', 'balance', 'adjustment', 'refund')),
    'in a simulated database every row is succeeded and counts';

  -- reset_demo clears demo payment state (planted here; the demo itself never creates any).
  perform pg_temp.as_nobody();
  insert into private.stripe_customers (user_id, customer_id) values (alex, 'cus_demo_alex');
  update profiles set card_brand = 'visa', card_last4 = '4242', card_consent_at = now() where id = alex;
  insert into checkout_sessions (id, customer_id, payload) values (gen_random_uuid(), alex, '{}');
  insert into payment_tasks (job_id, customer_id, kind, amount) values (j, sam, 'balance', 5);
  perform pg_temp.as_user(alex);
  perform public.reset_demo();
  perform pg_temp.as_nobody();
  assert (select count(*) from private.stripe_customers where user_id = alex) = 0
     and (select count(*) from checkout_sessions) = 0 and (select count(*) from payment_tasks) = 0
     and (select card_brand is null and card_last4 is null and card_consent_at is null from profiles where id = alex),
    'reset_demo must clear demo payment state';
  assert (select payments_mode = 'simulated' from app_settings where id = 1);
end $$;

-- ---------------------------------------------------------------------------
-- 2. Privileges: nothing new is reachable by the browser
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  f text; got text[];
  pay_fns text[] := array[
    'public.pay_prepare_checkout(uuid,uuid,jsonb)', 'public.pay_checkout(uuid,uuid)', 'public.pay_attach_checkout_intent(uuid,uuid,text,text)',
    'public.pay_mark_checkout_paid(uuid,text,integer,text,text)',
    'public.pay_finalize_checkout(uuid,text,integer,text,text)', 'public.pay_claim_payment_tasks(integer)',
    'public.pay_complete_payment_task(uuid,boolean,text,text,boolean)', 'public.pay_queue_balance_retry(uuid,uuid)',
    'public.pay_record_stripe_event(text,text)', 'public.pay_forget_stripe_event(text)',
    'public.pay_payment_by_intent(text)', 'public.pay_mark_intent_result(text,boolean,text)',
    'public.pay_customer(uuid)', 'public.pay_set_customer(uuid,text)', 'public.pay_set_card(uuid,text,text,boolean)',
    'public.pay_clear_card(uuid)', -- 20261203000020
    'public.pay_alert_owner(text,text,integer)']; -- 20261203000021
  internal text[] := array[
    'public.confirm_clean_checked(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)',
    'public.owner_overview_base()', 'public.reset_demo_base()', 'public.go_live_base(text)', 'public.go_live(text)',
    'public.jobs_cancel_payment_tasks()', 'public.jobs_release_money()', 'public.profiles_release_money()', 'public.finalize_job(uuid)', 'public.cancel_job(uuid,text)',
    'public.owner_close_job(uuid,boolean,text)', 'public.generate_recurring_visits()'];
begin
  -- The route functions: service role only. The list is exhaustive (every pay_* function).
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace and p.proname like 'pay\_%' order by 1);
  assert got = array(select f2::regprocedure::text from unnest(pay_fns) f2 order by 1), format('pay_ functions: %s', got);
  foreach f in array pay_fns loop
    assert has_function_privilege('service_role', f, 'execute'), f || ' must be callable by the service role';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ' must not be callable by signed-in users';
    assert not has_function_privilege('anon', f, 'execute'), f || ' must not be callable by visitors';
    assert (select prosecdef and proconfig::text like '%search_path=%' from pg_proc where oid = f::regprocedure),
      f || ' must be security definer with a fixed search_path';
  end loop;
  foreach f in array internal loop
    assert not has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute'),
      f || ' must not be callable by an API role';
  end loop;
  -- The only new client RPCs.
  assert has_function_privilege('authenticated', 'public.owner_retry_payment(uuid)', 'execute')
     and has_function_privilege('authenticated', 'public.owner_mark_paid_offline(uuid,text)', 'execute')
     and has_function_privilege('authenticated', 'public.owner_resolve_unknown_payment(uuid,boolean,text)', 'execute')
     and has_function_privilege('authenticated', 'public.owner_write_off_payment(uuid)', 'execute')
     and not has_function_privilege('anon', 'public.owner_write_off_payment(uuid)', 'execute')
     and has_function_privilege('authenticated', 'public.crew_can_view_payments(uuid)', 'execute')
     and has_function_privilege('authenticated', 'public.owner_overview()', 'execute')
     and has_function_privilege('authenticated', 'public.reset_demo()', 'execute')
     and has_function_privilege('authenticated', 'public.confirm_clean(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text)', 'execute');
  assert not has_function_privilege('anon', 'public.owner_resolve_unknown_payment(uuid,boolean,text)', 'execute')
     and not has_function_privilege('anon', 'public.crew_can_view_payments(uuid)', 'execute');
  assert not has_function_privilege('anon', 'public.owner_retry_payment(uuid)', 'execute')
     and not has_function_privilege('anon', 'public.owner_mark_paid_offline(uuid,text)', 'execute');
  -- Nothing in public is executable through PUBLIC or by anon beyond crew_invite_info.
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace
                 and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))
               order by 1);
  assert got = '{}', format('functions executable by PUBLIC: %s', got);
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute') order by 1);
  assert got = array['crew_invite_info(uuid)'], format('anon may execute only crew_invite_info, got %s', got);
  -- Schema private: no API role can use it, and no function in it is open.
  assert not has_schema_privilege('authenticated', 'private', 'usage') and not has_schema_privilege('anon', 'private', 'usage');
  got := array(select p.oid::regprocedure::text from pg_proc p
               where p.pronamespace = 'private'::regnamespace
                 and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))
               order by 1);
  assert got = '{}', format('private functions open to an API role: %s', got);
  -- Tables.
  foreach f in array array['public.checkout_sessions', 'public.payment_tasks', 'public.stripe_events',
                           'private.stripe_customers', 'private.payments_config'] loop
    assert not has_table_privilege('authenticated', f, 'select') and not has_table_privilege('anon', f, 'select')
       and not has_table_privilege('authenticated', f, 'insert') and not has_table_privilege('authenticated', f, 'update')
       and not has_table_privilege('authenticated', f, 'delete'), f || ' must be closed to the API roles';
    assert not has_any_column_privilege('authenticated', f, 'select') and not has_any_column_privilege('anon', f, 'select');
  end loop;
  assert (select bool_and(relrowsecurity) from pg_class
          where oid in ('public.checkout_sessions'::regclass, 'public.payment_tasks'::regclass, 'public.stripe_events'::regclass)),
    'RLS must be on';
  assert (select count(*) from pg_policies where tablename in ('checkout_sessions', 'payment_tasks', 'stripe_events')) = 0;
  -- The Stripe customer id is not a profiles column at all, and the card columns are read-only.
  assert not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and column_name ilike '%stripe_customer%'), 'no stripe customer id in public';
  assert not has_column_privilege('authenticated', 'public.profiles', 'card_last4', 'update')
     and not has_column_privilege('authenticated', 'public.profiles', 'card_brand', 'update')
     and not has_column_privilege('authenticated', 'public.profiles', 'card_consent_at', 'update');
  assert not has_table_privilege('authenticated', 'public.payments', 'insert')
     and not has_table_privilege('authenticated', 'public.payments', 'update')
     and not has_table_privilege('authenticated', 'public.jobs', 'update')
     and not has_table_privilege('authenticated', 'public.app_settings', 'update');
  insert into private.stripe_customers (user_id, customer_id) values (cara, 'cus_probe');
  insert into stripe_events (id, type) values ('evt_probe', 'probe');
end $$;

-- The same, by trying it as each role.
set local role authenticated;
do $$
declare cara uuid := '9b000000-0000-4000-8000-000000000001'; rec record; n int;
begin
  perform pg_temp.as_user(cara);
  -- select * on profiles still works and carries the card columns (and nothing about Stripe).
  select * into rec from profiles where id = cara;
  assert rec.id = cara and rec.card_last4 is null and to_jsonb(rec) ? 'card_consent_at' and not to_jsonb(rec) ? 'stripe_customer_id';
  assert (select payments_mode from app_settings where id = 1) = 'simulated', 'the client reads the mode';
  perform pg_temp.denied('select * from public.checkout_sessions');
  perform pg_temp.denied('select * from public.payment_tasks');
  perform pg_temp.denied('select * from public.stripe_events');
  perform pg_temp.denied('select * from private.stripe_customers');
  perform pg_temp.denied('select count(*) from private.payments_config');
  perform pg_temp.denied('insert into public.stripe_events (id) values (''x'')');
  perform pg_temp.denied('delete from public.payment_tasks where true');
  perform pg_temp.denied(format('update public.profiles set card_last4 = ''9999'' where id = %L', cara));
  perform pg_temp.denied('update public.app_settings set payments_mode = ''stripe'' where id = 1');
  perform pg_temp.denied('update public.payments set status = ''succeeded'' where true');
  perform pg_temp.denied('select private.set_payments_mode(''stripe'')');
  perform pg_temp.denied('select private.set_payments_config(null, null)');
  perform pg_temp.denied('select private.payments_mode()');
  perform pg_temp.denied(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), ''{}'')', cara));
  perform pg_temp.denied(format('select public.pay_attach_checkout_intent(gen_random_uuid(), %L, ''pi_x'', ''cus_x'')', cara));
  perform pg_temp.denied(format('select public.pay_checkout(%L, gen_random_uuid())', cara));
  perform pg_temp.denied('select public.pay_finalize_checkout(gen_random_uuid(), ''pi_x'', 100, ''visa'', ''4242'')');
  perform pg_temp.denied('select public.pay_claim_payment_tasks(20)');
  perform pg_temp.denied('select public.pay_complete_payment_task(gen_random_uuid(), true, ''pi_x'', null, false)');
  perform pg_temp.denied(format('select public.pay_queue_balance_retry(%L, gen_random_uuid())', cara));
  perform pg_temp.denied('select public.pay_record_stripe_event(''evt_x'', ''t'')');
  perform pg_temp.denied('select public.pay_forget_stripe_event(''evt_probe'')');
  perform pg_temp.denied('select public.pay_payment_by_intent(''pi_x'')');
  perform pg_temp.denied('select public.pay_mark_intent_result(''pi_x'', true, null)');
  perform pg_temp.denied(format('select public.pay_customer(%L)', cara));
  perform pg_temp.denied(format('select public.pay_set_customer(%L, ''cus_x'')', cara));
  perform pg_temp.denied(format('select public.pay_set_card(%L, ''visa'', ''4242'', true)', cara));
  perform pg_temp.denied('select public.confirm_clean_checked(gen_random_uuid(), 1, 1, 1, ''one_time'', ''standard'', ''a'', 1, 1, 1, 1, 1, ''{}'', ''light'', now(), now(), null, ''[]'', null, ''4242'')');
  perform pg_temp.denied('select public.finalize_job(gen_random_uuid())');
  perform pg_temp.denied('select public.go_live(''x@example.invalid'')');
  perform pg_temp.denied('select public.reset_demo_base()');
  perform pg_temp.denied('select public.owner_overview_base()');
  -- The owner RPCs are callable but owner-checked.
  perform pg_temp.fails('select public.owner_retry_payment(gen_random_uuid())', 'Owners only');
  perform pg_temp.fails('select public.owner_mark_paid_offline(gen_random_uuid(), ''cash'')', 'Owners only');
  perform pg_temp.fails('select public.owner_resolve_unknown_payment(gen_random_uuid(), false)', 'Owners only');
  perform pg_temp.fails('select public.owner_write_off_payment(gen_random_uuid())', 'Owners only');
  perform pg_temp.fails('select public.owner_overview()', 'Owners only');
  perform pg_temp.denied('select public.pay_mark_checkout_paid(gen_random_uuid(), ''pi_x'', 100, ''visa'', ''4242'')');
  perform pg_temp.denied('select private.clear_stripe_state(''CLEAR TEST DATA'')');
  perform pg_temp.denied('select private.release_job_money(gen_random_uuid())');
  assert (select count(*) from public.payment_owner_notes) = 0;
end $$;
reset role;
set local role anon;
do $$
begin
  perform pg_temp.denied('select * from public.checkout_sessions');
  perform pg_temp.denied('select * from public.payment_tasks');
  perform pg_temp.denied('select public.pay_record_stripe_event(''evt_x'', ''t'')');
  perform pg_temp.denied('select public.pay_claim_payment_tasks(1)');
  perform pg_temp.denied('select public.pay_checkout(gen_random_uuid(), gen_random_uuid())');
  perform pg_temp.denied('select public.owner_resolve_unknown_payment(gen_random_uuid(), false)');
  perform pg_temp.denied('select public.pay_finalize_checkout(gen_random_uuid(), ''pi_x'', 100, ''visa'', ''4242'')');
  perform pg_temp.denied('select public.owner_retry_payment(gen_random_uuid())');
  perform pg_temp.denied('select public.owner_mark_paid_offline(gen_random_uuid(), ''x'')');
  perform pg_temp.denied('select private.set_payments_mode(''stripe'')');
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- 3. go_live, then the switch to stripe
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
begin
  perform pg_temp.as_nobody();
  -- Demo-era payment state on real accounts (cus_probe / evt_probe from above, plus these).
  update profiles set card_brand = 'visa', card_last4 = '1111', card_consent_at = now() where id = cara;
  insert into checkout_sessions (id, customer_id, payload) values (gen_random_uuid(), cara, '{}');
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (cara, 'refund', 5, 'pi_demo_era');
  perform public.go_live('boss19@example.invalid');
  assert (select live and payments_mode = 'simulated' from app_settings where id = 1), 'go_live does not switch on real payments';
  assert (select count(*) from checkout_sessions) = 0 and (select count(*) from payment_tasks) = 0
     and (select count(*) from stripe_events) = 0 and (select count(*) from private.stripe_customers) = 0
     and (select count(*) from profiles where card_brand is not null or card_last4 is not null or card_consent_at is not null) = 0,
    'go_live must clear payment state recorded before the switch';
  perform pg_temp.as_user(boss);
  perform pg_temp.fails('select public.reset_demo()', 'Demo account required');
  perform pg_temp.as_nobody();

  perform private.set_payments_mode('stripe');
  assert (select payments_mode = 'stripe' from app_settings where id = 1);
  perform private.set_payments_mode('simulated');
  assert (select payments_mode = 'simulated' from app_settings where id = 1), 'the mode can be switched back';
  perform private.set_payments_mode('stripe');

  -- A second go_live on the live database removes nothing.
  insert into stripe_events (id, type) values ('evt_live', 'probe');
  insert into private.stripe_customers (user_id, customer_id) values (boss, 'cus_boss');
  perform public.go_live('boss19@example.invalid');
  assert (select count(*) from stripe_events) = 1 and (select count(*) from private.stripe_customers) = 1
     and (select payments_mode = 'stripe' from app_settings where id = 1), 'a repeated go_live wiped live payment state';
  delete from stripe_events where id = 'evt_live';
  delete from private.stripe_customers where user_id = boss;

  -- ---- going from test keys to live keys: nothing at stake, no confirmation needed -------
  insert into private.stripe_customers (user_id, customer_id) values (cara, 'cus_test_cara');
  update profiles set card_brand = 'visa', card_last4 = '4242', card_consent_at = now() where id = cara;
  insert into checkout_sessions (id, customer_id, payload) values (gen_random_uuid(), cara, '{}');
  insert into stripe_events (id, type) values ('evt_test', 'x');
  -- A checkout that is paid and not booked yet is a customer's money: that alone refuses the clear.
  insert into checkout_sessions (id, customer_id, payload, status, stripe_payment_intent_id, paid_at, paid_amount_cents)
  values ('9c000000-0000-4000-8000-0000000000aa', cara, '{}', 'paid', 'pi_test_paid', now(), 4500);
  perform pg_temp.fails('select private.clear_stripe_state()',
    'There are 0 card payment(s), 0 waiting payment task(s) and 1 paid checkout(s) not yet booked on record. If they are all test-mode data, run private.clear_stripe_state(''CLEAR TEST DATA'').');
  assert (select count(*) from private.stripe_customers) = 1;
  delete from checkout_sessions where id = '9c000000-0000-4000-8000-0000000000aa';
  assert private.clear_stripe_state() = '{"stripe_customers": 1, "cards": 1, "checkout_sessions": 1, "tasks_cancelled": 0}'::jsonb;
  assert (select count(*) from private.stripe_customers) = 0 and (select count(*) from checkout_sessions) = 0
     and (select count(*) from stripe_events) = 0
     and (select card_brand is null and card_last4 is null and card_consent_at is null from profiles where id = cara),
    'test-mode customers and cards are forgotten';

  update profiles set role = 'crew', crew_active = true where id = '9b000000-0000-4000-8000-000000000003';
  delete from notifications where true;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Stripe mode: the client cannot book; prepare validates and writes no job
-- ---------------------------------------------------------------------------
-- As the service role, the way the routes arrive.
set local role service_role;
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  cleo uuid := '9b000000-0000-4000-8000-000000000003';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  fay uuid := '9b000000-0000-4000-8000-000000000009';
  slot timestamptz := date_trunc('hour', now()) + interval '6 days';
  req uuid := gen_random_uuid(); req2 uuid := gen_random_uuid(); req3 uuid;
  p jsonb; r jsonb; r2 jsonb; f jsonb; f2 jsonb; j uuid; before text; t payment_tasks%rowtype;
begin
  -- The browser's confirm_clean is closed, whatever it sends.
  perform pg_temp.as_user(cara);
  perform pg_temp.fails($q$select public.confirm_clean(gen_random_uuid(), 1, 1, 48, 'baseline_deep', 'deep', 'a', 42.25, -83.6, 1200, 2, 1, '{}', 'moderate', now() + interval '5 days', now() + interval '5 days 3 hours', null, '[{"room_name":"K","customer_photo_url":"x"}]', null)$q$,
    'Online payment is required to book');
  perform pg_temp.as_nobody();

  p := pg_temp.payload(cara, 'baseline_deep', 'deep', slot);
  before := (select count(*) from jobs)::text || '/' || (select count(*) from job_rooms)::text || '/' || (select count(*) from payments)::text
            || '/' || (select count(*) from notifications)::text || '/' || (select count(*) from job_photos)::text;
  -- The caller's own claims come back untouched.
  perform pg_temp.as_user(boss);
  r := public.pay_prepare_checkout(cara, req, p);
  assert auth.uid() = boss, 'prepare must restore the caller''s claims';
  perform pg_temp.as_nobody();
  assert r ->> 'status' = 'open' and (r ->> 'request_id')::uuid = req, r::text;
  assert (r ->> 'total')::numeric = (p ->> 'p_expected_total')::numeric and (r ->> 'deposit')::numeric = (p ->> 'p_expected_deposit')::numeric;
  assert (r ->> 'deposit_cents')::int = round((p ->> 'p_expected_deposit')::numeric * 100) and (r ->> 'deposit_cents')::int > 0
     and (r ->> 'total_cents')::int = round((p ->> 'p_expected_total')::numeric * 100);
  assert r ->> 'intent_type' = 'payment' and r -> 'stripe_customer_id' = 'null'::jsonb and r -> 'stripe_payment_intent_id' = 'null'::jsonb
     and r ->> 'email' = 'cara@example.invalid' and r ->> 'full_name' = 'Cara Customer';
  assert (r -> 'quote' ->> 'total')::numeric = (r ->> 'total')::numeric and (r -> 'quote' ->> 'serviceable')::boolean;
  assert before = (select count(*) from jobs)::text || '/' || (select count(*) from job_rooms)::text || '/' || (select count(*) from payments)::text
            || '/' || (select count(*) from notifications)::text || '/' || (select count(*) from job_photos)::text,
    'prepare must not write a job, a room, a payment or a notification';
  assert (select status = 'open' and customer_id = cara and deposit = (r ->> 'deposit')::numeric and payload = p
                 and expires_at between now() + interval '119 minutes' and now() + interval '121 minutes' and consent_at is not null
          from checkout_sessions where id = req), 'the session is stored';
  assert auth.uid() is null, 'no user is left signed in';
  -- What the complete route reads: the session for its owner, nothing for anybody else.
  assert public.pay_checkout(cara, req) = jsonb_build_object('status', 'open', 'job_id', null,
           'stripe_payment_intent_id', null, 'deposit_cents', (r ->> 'deposit_cents')::int,
           'superseded_intent_ids', '[]'::jsonb), public.pay_checkout(cara, req)::text;
  assert public.pay_checkout(dan, req) is null, 'another user''s request id reads as unknown';
  assert public.pay_checkout(cara, gen_random_uuid()) is null and public.pay_checkout(null, req) is null
     and public.pay_checkout(cara, null) is null;

  -- Exactly confirm_clean's refusals, with its codes.
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"p_lat": 44.9, "p_lng": -85.9}'),
    'Outside our service area', 'CS005');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara,
    p || jsonb_build_object('p_expected_total', (p ->> 'p_expected_total')::numeric - 1)),
    'Your quote changed. Review the updated estimate before confirming.', 'CS001');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p - 'p_expected_deposit'),
    'Your quote changed. Review the updated estimate before confirming.', 'CS001');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara,
    p || jsonb_build_object('p_scheduled_window', now() - interval '1 hour')), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara,
    p || jsonb_build_object('p_scheduled_end', slot + interval '20 hours')), 'Choose a new arrival window');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara,
    p || jsonb_build_object('p_rooms', jsonb_build_array(jsonb_build_object('room_name', 'K', 'customer_photo_url',
           'sb://job-photos/' || dan || '/rooms/k.jpg')))), 'Invalid photo reference');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara,
    p || jsonb_build_object('p_rooms', jsonb_build_array(jsonb_build_object('room_name', 'K', 'customer_photo_url',
           'sb://job-photos/' || cara || '/rooms/never-uploaded.jpg')))), 'Invalid photo reference');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara,
    p || '{"p_rooms": [{"room_name": "", "customer_photo_url": "x"}]}'), 'Every room needs a name and an overview photo');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"p_rooms": []}'),
    'Add at least one room');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p - 'p_lat'),
    'Choose your address from the suggestions');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"p_booking_type": "one_time", "p_tier": "standard"}'),
    'New clients start with a baseline Deep Clean. It sets the standard every later clean is checked against.');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"p_booking_type": "credit_deep"}'),
    'New clients start with a baseline Deep Clean. It sets the standard every later clean is checked against.');
  -- And the checkout's own.
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p - 'consent'),
    'Please authorise the card to continue');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"consent": "true"}'),
    'Please authorise the card to continue');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"p_lat": "north"}'),
    'Invalid booking details');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p || '{"p_rooms": {"a": 1}}'),
    'Invalid booking details');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, '[]'), 'Invalid booking details');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cleo, p), 'Only customers can book');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', boss, p), 'Only customers can book');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', gen_random_uuid(), p), 'Only customers can book');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(null, gen_random_uuid(), %L)', p), 'Missing checkout reference');
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, null, %L)', cara, p), 'Missing checkout reference');
  -- Another user's request id: indistinguishable from an unknown one, and the session is untouched.
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, %L, %L)', dan, req, pg_temp.payload(dan, 'baseline_deep', 'deep', slot)),
    'Checkout not found');
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_dan'', ''cus_dan'')', req, dan), 'Checkout not found');
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, null, ''pi_dan'', ''cus_dan'')', req), 'Checkout not found');
  assert (select customer_id = cara and stripe_payment_intent_id is null from checkout_sessions where id = req);
  assert (select count(*) from checkout_sessions) = 1, 'a refused prepare leaves no session behind';
  assert (select count(*) from jobs where customer_id in (cara, dan)) = 0;

  -- attach
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, '''', ''cus_cara'')', req, cara), 'Missing payment reference');
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_1'', null)', req, cara), 'Missing payment reference');
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(gen_random_uuid(), %L, ''pi_1'', ''cus_cara'')', cara), 'Checkout not found');
  perform public.pay_attach_checkout_intent(req, cara, 'pi_1', 'cus_cara');
  perform public.pay_attach_checkout_intent(req, cara, 'pi_1', 'cus_cara'); -- again: no change
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_1'', ''cus_other'')', req, cara),
    'Your payment details changed. Please try again.', 'CS007');
  assert (public.pay_checkout(cara, req)) ->> 'stripe_payment_intent_id' = 'pi_1' and public.pay_checkout(dan, req) is null;
  r2 := public.pay_prepare_checkout(cara, req, p);
  assert r2 ->> 'stripe_payment_intent_id' = 'pi_1' and r2 ->> 'stripe_customer_id' = 'cus_cara' and r2 -> 'superseded_intent_id' = 'null'::jsonb,
    'a repeated start reuses the intent made for the same deposit';
  assert (public.pay_customer(cara)) ->> 'stripe_customer_id' = 'cus_cara' and (public.pay_customer(cara)) ->> 'payments_mode' = 'stripe'
     and (public.pay_customer(cara)) ->> 'email' = 'cara@example.invalid' and public.pay_customer(gen_random_uuid()) is null;
  assert public.pay_set_customer(cara, 'cus_late') = 'cus_cara', 'the first Stripe customer wins';
  assert public.pay_set_customer(dan, 'cus_dan') = 'cus_dan';
  -- One Stripe customer cannot be attached to two people.
  perform public.pay_prepare_checkout(dan, req2, pg_temp.payload(dan, 'baseline_deep', 'deep', slot));
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_1'', ''cus_dan'')', req2, dan),
    'This payment belongs to another checkout');

  -- ---- finalize: wrong amount never books ----------------------------------------------
  perform pg_temp.fails(format('select public.pay_finalize_checkout(gen_random_uuid(), ''pi_1'', 100, ''visa'', ''4242'')'), 'Checkout not found');
  perform pg_temp.fails(format('select public.pay_finalize_checkout(%L, ''pi_unknown'', 100, ''visa'', ''4242'')', req),
    'This payment does not belong to this checkout');
  perform pg_temp.fails(format('select public.pay_finalize_checkout(%L, ''pi_1'', null, ''visa'', ''4242'')', req), 'Missing payment reference');
  perform pg_temp.fails(format('select public.pay_finalize_checkout(%L, ''pi_1'', -5, ''visa'', ''4242'')', req), 'Missing payment reference');
  f := public.pay_finalize_checkout(req, 'pi_1', (r ->> 'deposit_cents')::int - 1, 'visa', '4242');
  assert f ->> 'status' = 'amount_mismatch' and f -> 'job_id' = 'null'::jsonb and f ->> 'refund_task_id' is not null, f::text;
  assert (select count(*) from jobs where customer_id = cara) = 0 and (select count(*) from payments where customer_id = cara) = 0,
    'a wrong amount must not book';
  select * into t from payment_tasks where id = (f ->> 'refund_task_id')::uuid;
  assert t.kind = 'refund' and t.job_id is null and t.status = 'queued' and t.stripe_intent_id = 'pi_1' and t.customer_id = cara
     and round(t.amount * 100) = (r ->> 'deposit_cents')::int - 1 and t.checkout_session_id = req, 'the whole amount paid is queued for refund';
  assert (select status = 'failed' and fail_status = 'amount_mismatch' and job_id is null from checkout_sessions where id = req);
  -- Again (client + webhook): the same answer, still one refund, still no job; even with the right amount now.
  f2 := public.pay_finalize_checkout(req, 'pi_1', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f2 ->> 'status' = 'amount_mismatch' and f2 ->> 'refund_task_id' = f ->> 'refund_task_id';
  assert (select count(*) from payment_tasks) = 1 and (select count(*) from jobs where customer_id = cara) = 0;
  assert (public.pay_checkout(cara, req)) ->> 'status' = 'failed' and (public.pay_checkout(cara, req)) -> 'job_id' = 'null'::jsonb
     and (public.pay_checkout(cara, req)) ->> 'stripe_payment_intent_id' = 'pi_1';
  -- The request id is spent.
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, %L, %L)', cara, req, p),
    'This checkout has ended. Review your booking and try again.', 'CS006');
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_9'', ''cus_cara'')', req, cara), 'Checkout not found');
  assert (public.pay_payment_by_intent('pi_1')) ->> 'type' = 'checkout' and (public.pay_payment_by_intent('pi_1')) ->> 'status' = 'failed'
     and ((public.pay_payment_by_intent('pi_1')) ->> 'request_id')::uuid = req and ((public.pay_payment_by_intent('pi_1')) ->> 'user_id')::uuid = cara;

  -- ---- finalize: the happy path, twice --------------------------------------------------
  req3 := gen_random_uuid();
  r := public.pay_prepare_checkout(cara, req3, p);
  perform public.pay_attach_checkout_intent(req3, cara, 'pi_2', 'cus_cara');
  perform pg_temp.as_user(boss);
  f := public.pay_finalize_checkout(req3, 'pi_2', (r ->> 'deposit_cents')::int, 'Visa', '4242');
  assert auth.uid() = boss, 'finalize must restore the caller''s claims';
  perform pg_temp.as_nobody();
  assert f ->> 'status' = 'booked' and f ->> 'job_id' is not null and f -> 'refund_task_id' = 'null'::jsonb, f::text;
  j := (f ->> 'job_id')::uuid;
  assert (select customer_id = cara and status = 'open' and payments_mode = 'stripe' and deposit_status = 'paid' and balance_status is null
                 and booking_request_id = req3 and booking_type = 'baseline_deep' and service_tier = 'deep'
                 and estimated_price = (r ->> 'total')::numeric and deposit_amount = (r ->> 'deposit')::numeric
                 and round(deposit_amount * 100) = (r ->> 'deposit_cents')::int
                 and scheduled_window = slot and address = '918 Quartz Lane, Ypsilanti, MI' and quote = r -> 'quote'
          from jobs where id = j), 'the job is what confirm_clean would have written';
  assert (select count(*) = 1 and bool_and(room_name = 'Kitchen' and customer_photo_url = 'sb://job-photos/' || cara || '/rooms/k.jpg')
          from job_rooms where job_id = j);
  assert (select count(*) = 1 and bool_and(kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id = 'pi_2'
                                           and amount = (r ->> 'deposit')::numeric and method_label = 'Visa •••• 4242')
          from payments where job_id = j), 'one succeeded deposit carrying the intent';
  assert (select card_brand = 'visa' and card_last4 = '4242' and card_consent_at is not null and address = '918 Quartz Lane, Ypsilanti, MI'
          from profiles where id = cara), 'card and consent are saved';
  assert (select status = 'booked' and job_id = j from checkout_sessions where id = req3);
  assert pg_temp.notified(boss, 'job_booked', j) = 1 and pg_temp.notified(cleo, 'job_available', j) = 1, 'booking notifications as usual';
  -- Second call (the webhook after the client, or a retry): same job, nothing new.
  f2 := public.pay_finalize_checkout(req3, 'pi_2', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f2 ->> 'status' = 'booked' and (f2 ->> 'job_id')::uuid = j;
  f2 := public.pay_finalize_checkout(req3, 'pi_2', 1, null, null); -- even with nonsense: already booked
  assert f2 ->> 'status' = 'booked' and (f2 ->> 'job_id')::uuid = j;
  assert (select count(*) from jobs where customer_id = cara) = 1 and (select count(*) from payments where customer_id = cara) = 1
     and (select count(*) from payment_tasks) = 1 and pg_temp.notified(boss, 'job_booked', j) = 1, 'finalize twice booked or charged twice';
  r2 := public.pay_prepare_checkout(cara, req3, p);
  assert r2 ->> 'status' = 'booked' and (r2 ->> 'job_id')::uuid = j, 'a resumed checkout is told it is booked';
  assert public.pay_checkout(cara, req3) = jsonb_build_object('status', 'booked', 'job_id', j,
           'stripe_payment_intent_id', 'pi_2', 'deposit_cents', (r ->> 'deposit_cents')::int, 'superseded_intent_ids', '[]'::jsonb);
  assert public.pay_checkout(dan, req3) is null;
  assert (public.pay_payment_by_intent('pi_2')) ->> 'type' = 'checkout' and ((public.pay_payment_by_intent('pi_2')) ->> 'job_id')::uuid = j
     and (public.pay_payment_by_intent('pi_2')) ->> 'superseded' = 'false' and public.pay_payment_by_intent('pi_nope') is null
     and public.pay_payment_by_intent(null) is null;
  -- A second baseline while this one is booked is refused at prepare, before any payment.
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, gen_random_uuid(), %L)', cara, p), 'Your baseline Deep Clean is already booked');
  perform pg_temp.put('j_cara', j::text);
  perform pg_temp.put('dan_req', req2::text);
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- 5. Finalize when things moved between paying and booking
-- ---------------------------------------------------------------------------
do $$
declare
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  fay uuid := '9b000000-0000-4000-8000-000000000009';
  slot timestamptz := date_trunc('hour', now()) + interval '7 days';
  req uuid := pg_temp.getu('dan_req'); req2 uuid := gen_random_uuid(); req3 uuid := gen_random_uuid(); req4 uuid := gen_random_uuid();
  p jsonb; r jsonb; r2 jsonb; f jsonb; f2 jsonb; t payment_tasks%rowtype; j uuid; n int; old_base numeric;
begin
  perform pg_temp.as_nobody();
  -- ---- the price moved after the customer paid ------------------------------------------
  p := pg_temp.payload(dan, 'baseline_deep', 'deep', slot);
  r := public.pay_prepare_checkout(dan, req, p);
  perform public.pay_attach_checkout_intent(req, dan, 'pi_d1', 'cus_dan');
  select deep_base into old_base from rate_card where id = 1;
  update rate_card set deep_base = deep_base + 40 where id = 1;
  f := public.pay_finalize_checkout(req, 'pi_d1', (r ->> 'deposit_cents')::int, 'mastercard', '4444');
  assert f ->> 'status' = 'quote_changed' and f -> 'job_id' = 'null'::jsonb
     and f ->> 'reason' = 'Your quote changed. Review the updated estimate before confirming.', f::text;
  assert (select count(*) from jobs where customer_id = dan) = 0 and (select count(*) from payments where customer_id = dan) = 0,
    'a changed quote must not book';
  select * into t from payment_tasks where id = (f ->> 'refund_task_id')::uuid;
  assert t.kind = 'refund' and t.job_id is null and t.stripe_intent_id = 'pi_d1' and round(t.amount * 100) = (r ->> 'deposit_cents')::int,
    'the deposit paid is queued for refund in full';
  assert (select card_last4 is null from profiles where id = dan), 'no card is saved for a booking that did not happen';
  f2 := public.pay_finalize_checkout(req, 'pi_d1', (r ->> 'deposit_cents')::int, 'mastercard', '4444');
  assert f2 = f, 'the same answer the second time';
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_d1') = 1;
  update rate_card set deep_base = old_base where id = 1;
  -- Even with the price back, the closed checkout stays closed (its payment is being refunded).
  f2 := public.pay_finalize_checkout(req, 'pi_d1', (r ->> 'deposit_cents')::int, 'mastercard', '4444');
  assert f2 ->> 'status' = 'quote_changed' and (select count(*) from jobs where customer_id = dan) = 0;

  -- ---- the customer changed the booking: the old intent is superseded -------------------
  r := public.pay_prepare_checkout(dan, req2, p);
  perform public.pay_attach_checkout_intent(req2, dan, 'pi_d2', 'cus_dan');
  r2 := public.pay_prepare_checkout(dan, req2, pg_temp.payload(dan, 'baseline_deep', 'deep', slot, 2400));
  assert (r2 ->> 'deposit_cents')::int > (r ->> 'deposit_cents')::int;
  assert r2 ->> 'superseded_intent_id' = 'pi_d2' and r2 -> 'stripe_payment_intent_id' = 'null'::jsonb,
    'an intent for another amount is never handed back for reuse';
  -- The session is open with no current intent: the complete route still learns which intent might have been paid.
  assert public.pay_checkout(dan, req2) = jsonb_build_object('status', 'open', 'job_id', null, 'stripe_payment_intent_id', null,
           'deposit_cents', (r2 ->> 'deposit_cents')::int, 'superseded_intent_ids', '["pi_d2"]'::jsonb), public.pay_checkout(dan, req2)::text;
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_d2'', ''cus_dan'')', req2, dan),
    'This payment belongs to another checkout');
  perform public.pay_attach_checkout_intent(req2, dan, 'pi_d3', 'cus_dan');
  assert (public.pay_payment_by_intent('pi_d2')) ->> 'superseded' = 'true' and ((public.pay_payment_by_intent('pi_d2')) ->> 'request_id')::uuid = req2;
  -- The old intent was paid anyway (another tab): refunded, not booked, and the session lives on.
  f := public.pay_finalize_checkout(req2, 'pi_d2', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f ->> 'status' = 'amount_mismatch' and f ->> 'refund_task_id' is not null and (select count(*) from jobs where customer_id = dan) = 0;
  f2 := public.pay_finalize_checkout(req2, 'pi_d2', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f2 ->> 'refund_task_id' = f ->> 'refund_task_id' and (select count(*) from payment_tasks where stripe_intent_id = 'pi_d2') = 1;
  assert (select status = 'open' from checkout_sessions where id = req2);
  -- The old amount against the current intent is a mismatch too.
  -- (checked on a copy of the session so the real one can still be booked below)
  f := public.pay_finalize_checkout(req2, 'pi_d3', (r2 ->> 'deposit_cents')::int, 'mastercard', '4444');
  assert f ->> 'status' = 'booked', f::text;
  j := (f ->> 'job_id')::uuid;
  assert (select sqft = 2400 and round(deposit_amount * 100) = (r2 ->> 'deposit_cents')::int from jobs where id = j), 'the latest payload is what is booked';
  assert (select stripe_payment_intent_id = 'pi_d3' and method_label = 'Mastercard •••• 4444' from payments where job_id = j and kind = 'deposit');
  assert (select count(*) from jobs where customer_id = dan) = 1;
  perform pg_temp.put('j_dan', j::text);

  -- ---- expired sessions -------------------------------------------------------------------
  p := pg_temp.payload(fay, 'baseline_deep', 'deep', slot);
  r := public.pay_prepare_checkout(fay, req3, p);
  update checkout_sessions set expires_at = now() - interval '1 minute' where id = req3;
  -- No new payment can be started on it …
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_f1'', ''cus_fay'')', req3, fay), 'Checkout not found');
  perform private.flush_payments();
  assert (select status = 'expired' from checkout_sessions where id = req3), 'the sweep closes unpaid sessions';
  assert (public.pay_checkout(fay, req3)) ->> 'status' = 'expired' and (public.pay_checkout(fay, req3)) -> 'stripe_payment_intent_id' = 'null'::jsonb;
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_f1'', ''cus_fay'')', req3, fay), 'Checkout not found');
  perform pg_temp.fails(format('select public.pay_finalize_checkout(%L, ''pi_f1'', %s, ''visa'', ''4242'')', req3, r ->> 'deposit_cents'),
    'This payment does not belong to this checkout');
  assert (select count(*) from jobs where customer_id = fay) = 0;
  -- … but starting again re-opens it,
  r := public.pay_prepare_checkout(fay, req3, p);
  assert r ->> 'status' = 'open' and (select status = 'open' and expires_at > now() + interval '1 hour' from checkout_sessions where id = req3);
  perform public.pay_attach_checkout_intent(req3, fay, 'pi_f1', 'cus_fay');
  -- and a payment that did arrive on a session that has since expired is honoured while the booking is still valid.
  update checkout_sessions set expires_at = now() - interval '1 minute', status = 'expired' where id = req3;
  f := public.pay_finalize_checkout(req3, 'pi_f1', (r ->> 'deposit_cents')::int, 'amex', '0005');
  assert f ->> 'status' = 'booked' and (select count(*) from jobs where customer_id = fay) = 1, 'money that arrived is booked, not lost';
  -- Paid, but the arrival window has passed by the time the payment is confirmed: refunded.
  update jobs set status = 'cancelled' where id = (f ->> 'job_id')::uuid; -- frees fay's baseline for another checkout
  r := public.pay_prepare_checkout(fay, req4, p);
  perform public.pay_attach_checkout_intent(req4, fay, 'pi_f2', 'cus_fay');
  update checkout_sessions
     set payload = payload || jsonb_build_object('p_scheduled_window', now() - interval '2 hours', 'p_scheduled_end', now() + interval '1 hour')
   where id = req4;
  select count(*) into n from jobs where customer_id = fay;
  f := public.pay_finalize_checkout(req4, 'pi_f2', (r ->> 'deposit_cents')::int, 'amex', '0005');
  assert f ->> 'status' = 'quote_changed' and f ->> 'reason' = 'Choose a new arrival window' and f ->> 'refund_task_id' is not null, f::text;
  assert (select count(*) from jobs where customer_id = fay) = n, 'no job for a slot that has passed';
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_f2' and kind = 'refund' and status = 'queued') = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 5b. A replaced intent, and a payment with no card details (wallet)
-- ---------------------------------------------------------------------------
do $$
declare
  eve uuid := '9b000000-0000-4000-8000-000000000008';
  slot timestamptz := date_trunc('hour', now()) + interval '11 days';
  req uuid := gen_random_uuid(); r jsonb; r2 jsonb; f jsonb; f2 jsonb; j uuid; t payment_tasks%rowtype;
begin
  perform pg_temp.as_nobody();
  r := public.pay_prepare_checkout(eve, req, pg_temp.payload(eve, 'one_time', 'standard', slot));
  perform public.pay_attach_checkout_intent(req, eve, 'pi_e1', 'cus_eve');
  -- start found pi_e1 cancelled in Stripe and made another one for the same deposit.
  perform public.pay_attach_checkout_intent(req, eve, 'pi_e2', 'cus_eve');
  assert (select stripe_payment_intent_id = 'pi_e2' and superseded_intents = array['pi_e1'] and status = 'open' from checkout_sessions where id = req),
    'the replaced intent is remembered';
  r2 := public.pay_prepare_checkout(eve, req, pg_temp.payload(eve, 'one_time', 'standard', slot));
  assert r2 ->> 'stripe_payment_intent_id' = 'pi_e2' and (public.pay_checkout(eve, req)) ->> 'stripe_payment_intent_id' = 'pi_e2'
     and (public.pay_checkout(eve, req)) -> 'superseded_intent_ids' = '["pi_e1"]'::jsonb;
  -- A replaced intent cannot be attached again (here or to any other checkout).
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_e1'', ''cus_eve'')', req, eve),
    'This payment belongs to another checkout');
  -- The replaced one turns up paid after all: found, refunded in full, never booked.
  assert (public.pay_payment_by_intent('pi_e1')) = jsonb_build_object('type', 'checkout', 'request_id', req, 'user_id', eve,
           'status', 'open', 'job_id', null, 'deposit_cents', (r ->> 'deposit_cents')::int, 'superseded', true);
  f := public.pay_finalize_checkout(req, 'pi_e1', (r ->> 'deposit_cents')::int, 'visa', '4242');
  f2 := public.pay_finalize_checkout(req, 'pi_e1', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f ->> 'status' = 'amount_mismatch' and f -> 'job_id' = 'null'::jsonb and f2 ->> 'refund_task_id' = f ->> 'refund_task_id';
  select * into t from payment_tasks where id = (f ->> 'refund_task_id')::uuid;
  assert t.kind = 'refund' and t.status = 'queued' and t.stripe_intent_id = 'pi_e1' and round(t.amount * 100) = (r ->> 'deposit_cents')::int
     and (select count(*) from payment_tasks where stripe_intent_id = 'pi_e1') = 1, 'one full refund for the replaced intent';
  assert (select count(*) from jobs where customer_id = eve and booking_request_id = req) = 0
     and (select status = 'open' from checkout_sessions where id = req) and (select card_last4 is null from profiles where id = eve);
  -- The current intent, paid with a wallet: Stripe gave no brand or digits.
  f := public.pay_finalize_checkout(req, 'pi_e2', (r ->> 'deposit_cents')::int, null, null);
  assert f ->> 'status' = 'booked', f::text;
  j := (f ->> 'job_id')::uuid;
  assert (select card_consent_at is not null and card_brand is null and card_last4 is null from profiles where id = eve),
    'consent is recorded even when the card details are unknown';
  assert (select status = 'succeeded' and stripe_payment_intent_id = 'pi_e2' and method_label = 'Card on file' from payments where job_id = j and kind = 'deposit');
  assert (select count(*) from jobs where customer_id = eve and booking_request_id = req) = 1, 'booked once';
  -- Paid twice in the end (old and new intent): one booking, one refund.
  f2 := public.pay_finalize_checkout(req, 'pi_e1', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert f2 ->> 'status' = 'amount_mismatch' and (select count(*) from payment_tasks where stripe_intent_id = 'pi_e1') = 1
     and (select count(*) from jobs where customer_id = eve and booking_request_id = req) = 1;
  f2 := public.pay_finalize_checkout(req, 'pi_e2', (r ->> 'deposit_cents')::int, null, null);
  assert f2 ->> 'status' = 'booked' and (f2 ->> 'job_id')::uuid = j;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Approval queues exactly one balance; completing it
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  j uuid := pg_temp.getu('j_cara'); jb jobs%rowtype; t payment_tasks%rowtype; c jsonb; c2 jsonb; r jsonb; o jsonb;
  v_balance numeric; v_collected numeric; n int;
begin
  perform pg_temp.as_user(boss);
  v_collected := (public.owner_overview() ->> 'collected')::numeric;
  assert exists (select 1 from payments p join jobs jj on jj.id = p.job_id where jj.payments_mode = 'simulated' and p.status = 'succeeded' and p.amount > 0);
  assert v_collected = (select sum(p.amount) from payments p join jobs jj on jj.id = p.job_id
                        where p.status = 'succeeded' and p.kind = 'deposit' and jj.payments_mode = 'stripe'),
    'live: collected = the card deposits that succeeded; simulated rows from before the switch are not money';
  perform pg_temp.as_nobody();
  select * into jb from jobs where id = j;
  v_balance := jb.estimated_price - jb.deposit_amount;
  assert v_balance > 0;
  perform pg_temp.to_review(j);
  delete from notifications where true;

  -- The customer approves.
  perform pg_temp.as_user(cara);
  r := public.review_job(j, true);
  assert (r ->> 'balance_charged')::numeric = v_balance and (r ->> 'baseline_locked')::boolean;
  perform pg_temp.as_nobody();
  assert (select status = 'completed' and balance_status = 'due' and deposit_status = 'paid' from jobs where id = j), 'the job completes; the balance is due';
  assert (select baseline_job_id = j from profiles where id = cara), 'the baseline is locked as before';
  assert (select count(*) = 1 and bool_and(kind = 'balance' and status = 'queued' and amount = v_balance and attempts = 0
                                           and customer_id = cara and next_attempt_at <= now())
          from payment_tasks where job_id = j), 'exactly one balance task';
  assert (select count(*) = 1 and bool_and(status = 'pending' and amount = v_balance and stripe_payment_intent_id is null
                                           and method_label = 'Visa •••• 4242')
          from payments where job_id = j and kind = 'balance'), 'a pending balance payment, not a succeeded one';
  assert (select payment_id = (select id from payments where job_id = j and kind = 'balance') from payment_tasks where job_id = j);
  assert pg_temp.notified(cara, 'job_completed', j) = 1 and pg_temp.notified(cara, 'payment_succeeded', j) = 0;
  -- The approve + auto-approve race: whoever comes second changes nothing.
  update jobs set auto_approve_at = now() - interval '1 minute' where id = j;
  assert public.auto_approve_due() = 0;
  perform pg_temp.fails(format('select public.finalize_job(%L)', j), 'Job is not awaiting review');
  perform pg_temp.as_user(cara);
  perform pg_temp.fails(format('select public.review_job(%L, true)', j), 'This clean is not waiting for your review');
  perform pg_temp.as_nobody();
  assert (select count(*) from payment_tasks where job_id = j) = 1 and (select count(*) from payments where job_id = j and kind = 'balance') = 1;
  -- And the table itself refuses a second live balance.
  begin
    insert into payment_tasks (job_id, customer_id, kind, amount) values (j, cara, 'balance', v_balance);
    raise exception 'a second balance task was accepted';
  exception when unique_violation then null;
  end;
  -- Money not yet taken is not counted.
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert (o ->> 'collected')::numeric = v_collected, 'a pending balance is not collected';
  assert (o ->> 'unpaid_balances')::numeric = v_balance and jsonb_array_length(o -> 'unpaid') = 1
     and o -> 'unpaid' -> 0 ->> 'job_id' = j::text and o -> 'unpaid' -> 0 ->> 'status' = 'due'
     and (o -> 'unpaid' -> 0 ->> 'amount')::numeric = v_balance and o -> 'unpaid' -> 0 ->> 'kind' = 'balance';
  perform pg_temp.as_nobody();

  -- ---- claim -------------------------------------------------------------------------------
  t := pg_temp.task(j, 'balance');
  assert (select count(*) from public.pay_claim_payment_tasks(0)) = 0;
  c := pg_temp.claim(j, 'balance');
  assert (c ->> 'task_id')::uuid = t.id and c ->> 'kind' = 'balance' and (c ->> 'customer_id')::uuid = cara
     and (c ->> 'amount_cents')::int = round(v_balance * 100) and c ->> 'currency' = 'usd'
     and c ->> 'stripe_customer_id' = 'cus_cara' and c -> 'payment_intent_id' = 'null'::jsonb
     and (c ->> 'attempt')::int = 1 and c ->> 'idempotency_key' = 'task:' || t.id || ':1', c::text;
  assert (select status = 'processing' and claimed_at is not null and tries = 1 from payment_tasks where id = t.id);
  assert (select count(*) from public.pay_claim_payment_tasks(20) x where x ->> 'job_id' = j::text) = 0, 'a claimed task is not handed out twice';
  -- The result never came back (crash, timeout): the same attempt, the same key.
  update payment_tasks set claimed_at = now() - interval '11 minutes' where id = t.id;
  c2 := pg_temp.claim(j, 'balance');
  assert c2 = c, 'a re-claimed attempt must carry the same idempotency key';
  assert (select tries = 2 and attempts = 0 from payment_tasks where id = t.id);

  -- ---- success ---------------------------------------------------------------------------
  perform pg_temp.fails(format('select public.pay_complete_payment_task(%L, true, null, null, false)', t.id), 'Missing payment reference');
  perform pg_temp.fails('select public.pay_complete_payment_task(gen_random_uuid(), true, ''pi_x'', null, false)', 'Payment task not found');
  perform pg_temp.fails(format('select public.pay_complete_payment_task(%L, null, ''pi_x'', null, false)', t.id), 'Missing payment result');
  perform public.pay_complete_payment_task(t.id, true, 'pi_bal_cara', null, false);
  assert (select status = 'done' and attempts = 1 and last_error is null from payment_tasks where id = t.id);
  assert (select status = 'succeeded' and stripe_payment_intent_id = 'pi_bal_cara' and attempts = 1 and amount = v_balance
          from payments where job_id = j and kind = 'balance');
  assert (select balance_status = 'paid' and status = 'completed' from jobs where id = j);
  assert pg_temp.notified(cara, 'payment_succeeded', j) = 1 and pg_temp.notified(boss, 'payment_failed', j) = 0;
  assert (select body like 'We charged $' || to_char(v_balance, 'FM999,990.00') || ' to your card for the balance of your deep clean.%'
          from notifications where user_id = cara and kind = 'payment_succeeded');
  -- Told again (webhook, retry) — even told it failed: nothing changes.
  perform public.pay_complete_payment_task(t.id, true, 'pi_bal_cara', null, false);
  perform public.pay_complete_payment_task(t.id, false, null, 'late failure', true);
  perform public.pay_mark_intent_result('pi_bal_cara', false, 'late failure');
  perform public.pay_mark_intent_result('pi_unknown', true, null);
  assert (select status = 'done' and attempts = 1 from payment_tasks where id = t.id)
     and (select status = 'succeeded' from payments where job_id = j and kind = 'balance')
     and (select balance_status = 'paid' from jobs where id = j) and pg_temp.notified(cara, 'payment_succeeded', j) = 1
     and pg_temp.notified(cara, 'payment_failed', j) = 0, 'a succeeded payment is never downgraded';
  assert (public.pay_payment_by_intent('pi_bal_cara')) ->> 'type' = 'payment' and (public.pay_payment_by_intent('pi_bal_cara')) ->> 'kind' = 'balance'
     and (public.pay_payment_by_intent('pi_bal_cara')) ->> 'status' = 'succeeded' and ((public.pay_payment_by_intent('pi_bal_cara')) ->> 'task_id')::uuid = t.id
     and ((public.pay_payment_by_intent('pi_bal_cara')) ->> 'amount_cents')::int = round(v_balance * 100);
  assert (select count(*) from public.pay_claim_payment_tasks(20) x where x ->> 'job_id' = j::text) = 0;
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert (o ->> 'collected')::numeric = v_collected + v_balance and (o ->> 'unpaid_balances')::numeric = 0 and o -> 'unpaid' = '[]'::jsonb,
    'collected grows only when the charge succeeds';
  perform pg_temp.as_nobody();
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', cara, j), 'Nothing to retry');
end $$;

-- ---------------------------------------------------------------------------
-- 7. Card failure, the retry schedule, final failure, retry and paid offline
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '9 days';
  j uuid := pg_temp.getu('j_dan'); j2 uuid; j3 uuid; t payment_tasks%rowtype; c jsonb; o jsonb; v_balance numeric; v_collected numeric;
begin
  perform pg_temp.as_nobody();
  perform pg_temp.to_review(j);
  delete from notifications where true;
  -- Auto-approval (cron, nobody signed in) queues the balance the same way.
  update jobs set auto_approve_at = now() - interval '1 minute' where id = j;
  assert public.auto_approve_due() = 1 and public.auto_approve_due() = 0;
  select estimated_price - deposit_amount into v_balance from jobs where id = j;
  assert (select count(*) = 1 and bool_and(amount = v_balance and status = 'queued') from payment_tasks where job_id = j and kind = 'balance');
  t := pg_temp.task(j, 'balance');

  -- ---- first decline: +1 day -----------------------------------------------------------
  c := pg_temp.claim(j, 'balance');
  assert (c ->> 'attempt')::int = 1;
  -- (the route passes the failed PaymentIntent's id on a decline; it is not a payment)
  perform public.pay_complete_payment_task(t.id, false, 'pi_declined_1', 'Your card was declined.', true);
  t := pg_temp.task(j, 'balance');
  assert public.pay_payment_by_intent('pi_declined_1') is null, 'a declined intent is not recorded as a payment';
  assert t.status = 'queued' and t.attempts = 1 and t.schedule_step = 1 and t.last_error = 'Your card was declined.'
     and t.next_attempt_at between now() + interval '23 hours 59 minutes' and now() + interval '24 hours 1 minute', 'retry after one day';
  assert (select status = 'failed' and failure_message = 'Your card was declined.' and attempts = 1 and stripe_payment_intent_id is null
          from payments where job_id = j and kind = 'balance');
  assert (select balance_status = 'failed' and status = 'completed' from jobs where id = j), 'the clean stays completed; the balance is failed';
  assert pg_temp.notified(dan, 'payment_failed', j) = 1 and pg_temp.notified(boss, 'payment_failed', j) = 1;
  assert (select body like '%Update your card in the app and we''ll try again.' from notifications where user_id = dan and kind = 'payment_failed');
  assert pg_temp.claim(j, 'balance') is null, 'not retried before it is due';
  -- A second "failed" for the same attempt (duplicate webhook) is ignored.
  perform public.pay_complete_payment_task(t.id, false, null, 'again', true);
  perform public.pay_complete_payment_task(t.id, false, 'pi_declined_1', 'again', false);
  perform public.pay_mark_intent_result('pi_declined_1', false, 'again');
  assert (select attempts = 1 and schedule_step = 1 and status = 'queued' and last_error = 'Your card was declined.' from payment_tasks where id = t.id),
    'a decline is applied once, whoever reports it again';
  assert pg_temp.notified(dan, 'payment_failed', j) = 1 and pg_temp.notified(boss, 'payment_failed', j) = 1;
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert (o ->> 'unpaid_balances')::numeric = v_balance and o -> 'unpaid' -> 0 ->> 'status' = 'failed'
     and o -> 'unpaid' -> 0 ->> 'last_error' = 'Your card was declined.' and (o -> 'unpaid' -> 0 ->> 'attempts')::int = 1
     and o -> 'unpaid' -> 0 ->> 'next_attempt_at' is not null;
  v_collected := (o ->> 'collected')::numeric;
  perform pg_temp.as_nobody();

  -- ---- second decline: two more days (day 3) ---------------------------------------------
  update payment_tasks set next_attempt_at = now() - interval '1 second' where id = t.id;
  delete from notifications where true;
  c := pg_temp.claim(j, 'balance');
  assert (c ->> 'attempt')::int = 2 and c ->> 'idempotency_key' = 'task:' || t.id || ':2', 'a new attempt gets a new key';
  perform public.pay_complete_payment_task(t.id, false, null, 'Insufficient funds.', true);
  t := pg_temp.task(j, 'balance');
  assert t.status = 'queued' and t.attempts = 2 and t.schedule_step = 2
     and t.next_attempt_at between now() + interval '47 hours 59 minutes' and now() + interval '48 hours 1 minute', 'then two more days';
  assert pg_temp.notified(dan, 'payment_failed', j) = 1 and pg_temp.notified(boss, 'payment_failed', j) = 1;

  -- ---- third decline: final ----------------------------------------------------------------
  update payment_tasks set next_attempt_at = now() - interval '1 second' where id = t.id;
  delete from notifications where true;
  c := pg_temp.claim(j, 'balance');
  assert (c ->> 'attempt')::int = 3 and c ->> 'idempotency_key' = 'task:' || t.id || ':3';
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card has expired.', true);
  t := pg_temp.task(j, 'balance');
  assert t.status = 'failed' and t.attempts = 3 and t.last_error = 'Your card has expired.', 'left failed for the owner after the third decline';
  assert (select status = 'failed' and failure_message = 'Your card has expired.' and attempts = 3 from payments where job_id = j and kind = 'balance');
  assert (select balance_status = 'failed' and status = 'completed' from jobs where id = j);
  assert (select body like '%Update your card in the app.' from notifications where user_id = dan and kind = 'payment_failed');
  assert (select body like '%for the last time. Retry it or mark it paid offline.' from notifications where user_id = boss and kind = 'payment_failed');
  update payment_tasks set next_attempt_at = now() - interval '5 days' where id = t.id;
  assert pg_temp.claim(j, 'balance') is null, 'a finally failed task is never claimed again by itself';
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert (o ->> 'collected')::numeric = v_collected and (o ->> 'unpaid_balances')::numeric = v_balance
     and o -> 'unpaid' -> 0 ->> 'status' = 'failed' and o -> 'unpaid' -> 0 -> 'next_attempt_at' = 'null'::jsonb, 'failed money is not collected';
  perform pg_temp.as_nobody();
  assert (select sum(amount) from payments where job_id = j and status = 'succeeded') = (select deposit_amount from jobs where id = j),
    'only the deposit counts as paid on this job';

  -- ---- the customer updates the card and retries -------------------------------------------
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', cara, j), 'Not your job');
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(null, %L)', j), 'Not your job');
  perform pg_temp.fails(format('select public.pay_set_card(%L, ''visa'', ''42424'', false)', dan), 'Invalid card details');
  perform pg_temp.fails('select public.pay_set_card(gen_random_uuid(), ''visa'', ''4242'', false)', 'Account not found');
  perform public.pay_set_card(dan, 'Visa', '1881');
  assert (select card_brand = 'visa' and card_last4 = '1881' from profiles where id = dan);
  perform public.pay_queue_balance_retry(dan, j);
  t := pg_temp.task(j, 'balance');
  assert t.status = 'queued' and t.schedule_step = 0 and t.attempts = 3 and t.next_attempt_at <= now();
  assert (select balance_status = 'due' from jobs where id = j) and (select status = 'pending' from payments where job_id = j and kind = 'balance');
  assert (select count(*) from payment_tasks where job_id = j and kind = 'balance') = 1, 'a retry re-uses the task: still one balance';
  c := pg_temp.claim(j, 'balance');
  assert (c ->> 'attempt')::int = 4 and c ->> 'idempotency_key' = 'task:' || t.id || ':4', 'a retry never re-uses an old idempotency key';
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', dan, j), 'Nothing to retry'); -- already with Stripe
  perform public.pay_complete_payment_task(t.id, true, 'pi_bal_dan', null, false);
  assert (select balance_status = 'paid' from jobs where id = j)
     and (select status = 'succeeded' and failure_message is null and stripe_payment_intent_id = 'pi_bal_dan' from payments where job_id = j and kind = 'balance');
  assert (select sum(amount) from payments where job_id = j and status = 'succeeded') = (select estimated_price from jobs where id = j);

  -- ---- a failure that cannot be retried is final at once; the owner retries -----------------
  j2 := pg_temp.checkout(dan, 'one_time', 'standard', slot, 'pi_d4');
  perform pg_temp.to_review(j2);
  perform pg_temp.as_user(dan);
  perform public.review_job(j2, true);
  perform pg_temp.as_nobody();
  t := pg_temp.task(j2, 'balance');
  c := pg_temp.claim(j2, 'balance');
  perform public.pay_complete_payment_task(t.id, false, null, 'No card on file', false);
  assert (select status = 'failed' and attempts = 1 from payment_tasks where id = t.id) and (select balance_status = 'failed' from jobs where id = j2);
  perform pg_temp.as_user(dan);
  perform pg_temp.fails(format('select public.owner_retry_payment(%L)', j2), 'Owners only');
  perform pg_temp.fails(format('select public.owner_mark_paid_offline(%L, ''cash'')', j2), 'Owners only');
  perform pg_temp.as_user(boss);
  perform pg_temp.fails('select public.owner_retry_payment(gen_random_uuid())', 'Job not found');
  perform pg_temp.fails(format('select public.owner_retry_payment(%L)', j), 'Nothing to retry'); -- already paid
  perform public.owner_retry_payment(j2);
  perform pg_temp.as_nobody();
  assert (select status = 'queued' and next_attempt_at <= now() and schedule_step = 0 from payment_tasks where id = t.id)
     and (select balance_status = 'due' from jobs where id = j2);

  -- ---- paid offline --------------------------------------------------------------------------
  c := pg_temp.claim(j2, 'balance');
  assert (c ->> 'attempt')::int = 2;
  perform pg_temp.as_user(boss);
  perform pg_temp.fails(format('select public.owner_mark_paid_offline(%L, ''cash'')', j2), 'A charge is in progress. Try again in a few minutes.');
  perform pg_temp.as_nobody();
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  v_collected := (o ->> 'collected')::numeric;
  perform public.owner_mark_paid_offline(j2, '  Paid cash on the day  ');
  perform pg_temp.fails(format('select public.owner_mark_paid_offline(%L, ''again'')', j2), 'Nothing is owed on this clean');
  perform pg_temp.fails(format('select public.owner_retry_payment(%L)', j2), 'Nothing to retry');
  o := public.owner_overview();
  perform pg_temp.as_nobody();
  select estimated_price - deposit_amount into v_balance from jobs where id = j2;
  assert (select status = 'cancelled' from payment_tasks where id = t.id);
  assert (select status = 'cancelled' from payments where job_id = j2 and kind = 'balance'), 'the failed card payment is closed, not left failed';
  assert (select count(*) = 1 and bool_and(status = 'succeeded' and amount = v_balance and method_label = 'Paid offline'
                                           and stripe_payment_intent_id is null)
          from payments where job_id = j2 and kind = 'adjustment'), 'an adjustment records the offline payment';
  assert (select count(*) = 1 and bool_and(n.note = 'Paid cash on the day') from payment_owner_notes n
          join payments p on p.id = n.payment_id where p.job_id = j2 and p.kind = 'adjustment'), 'the owner''s note is kept apart from the payment row';
  assert not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'payments' and column_name = 'note');
  assert (select balance_status = 'paid' from jobs where id = j2);
  assert (o ->> 'collected')::numeric = v_collected + v_balance and (o ->> 'unpaid_balances')::numeric = 0;
  update payment_tasks set next_attempt_at = now() - interval '5 days' where id = t.id;
  assert pg_temp.claim(j2, 'balance') is null, 'nothing is charged after it was paid offline';
  assert (select sum(amount) from payments where job_id = j2 and status = 'succeeded') = (select estimated_price from jobs where id = j2);
  perform pg_temp.put('j_dan2', j2::text);
end $$;

-- ---------------------------------------------------------------------------
-- 8. Cancellation: refund, forfeit, owner cancel, no-show
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  cleo uuid := '9b000000-0000-4000-8000-000000000003';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  far timestamptz := date_trunc('hour', now()) + interval '10 days';
  soon timestamptz := date_trunc('hour', now()) + interval '30 hours';
  j uuid; j2 uuid; j3 uuid; j4 uuid; j5 uuid; t payment_tasks%rowtype; c jsonb; r jsonb; o jsonb; v_dep numeric; v_collected numeric;
begin
  perform pg_temp.as_nobody();
  -- ---- customer cancels in time: one refund task -----------------------------------------
  j := pg_temp.checkout(cara, 'one_time', 'standard', far, 'pi_c3');
  select deposit_amount into v_dep from jobs where id = j;
  assert v_dep > 0;
  perform pg_temp.as_user(boss);
  v_collected := (public.owner_overview() ->> 'collected')::numeric;
  delete from notifications where true;
  perform pg_temp.as_user(cara);
  perform pg_temp.fails(format('select public.confirm_cancellation(%L, ''x'', false)', j),
    'The cancellation deadline changed the refund. Review the amount and confirm again.', 'CS002');
  r := public.confirm_cancellation(j, 'plans changed', true);
  assert (r ->> 'refunded')::boolean and (r ->> 'deposit')::numeric = v_dep;
  perform pg_temp.fails(format('select public.confirm_cancellation(%L, ''x'', true)', j), 'This clean can no longer be cancelled');
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' from jobs where id = j);
  assert (select count(*) = 1 and bool_and(kind = 'refund' and status = 'queued' and amount = v_dep and stripe_intent_id = 'pi_c3' and customer_id = cara)
          from payment_tasks where job_id = j), 'exactly one refund task, against the deposit intent';
  assert (select count(*) = 1 and bool_and(status = 'pending' and amount = -v_dep and stripe_refund_id is null)
          from payments where job_id = j and kind = 'refund'), 'a pending refund payment';
  assert (select count(*) from payments where job_id = j and kind = 'forfeit') = 0;
  perform pg_temp.as_user(boss);
  assert (public.owner_overview() ->> 'collected')::numeric = v_collected, 'a refund that has not gone out yet changes nothing';
  perform pg_temp.as_nobody();
  t := pg_temp.task(j, 'refund');
  c := pg_temp.claim(j, 'refund');
  assert c ->> 'kind' = 'refund' and c ->> 'payment_intent_id' = 'pi_c3' and (c ->> 'amount_cents')::int = round(v_dep * 100)
     and c ->> 'idempotency_key' = 'refund:' || t.id and c ->> 'stripe_customer_id' = 'cus_cara', c::text;
  perform public.pay_complete_payment_task(t.id, true, 're_c3', null, false);
  perform public.pay_complete_payment_task(t.id, true, 're_c3', null, false);
  assert (select status = 'done' from payment_tasks where id = t.id)
     and (select status = 'refunded' and stripe_refund_id = 're_c3' and amount = -v_dep from payments where job_id = j and kind = 'refund');
  assert pg_temp.notified(cara, 'refund_issued', j) = 1;
  assert (select status = 'succeeded' from payments where job_id = j and kind = 'deposit'), 'the deposit row keeps its history';
  perform pg_temp.as_user(boss);
  assert (public.owner_overview() ->> 'collected')::numeric = v_collected - v_dep, 'a refund that went out is subtracted';
  perform pg_temp.as_nobody();
  -- A refund that Stripe refuses for good goes to the owner, never to the customer.
  j5 := pg_temp.checkout(cara, 'one_time', 'standard', far + interval '1 day', 'pi_c7');
  perform pg_temp.as_user(cara);
  perform public.confirm_cancellation(j5, null, true);
  perform pg_temp.as_nobody();
  delete from notifications where true;
  t := pg_temp.task(j5, 'refund');
  c := pg_temp.claim(j5, 'refund');
  perform public.pay_complete_payment_task(t.id, false, null, 'charge_disputed', false);
  assert (select status = 'failed' from payment_tasks where id = t.id) and (select status = 'failed' from payments where job_id = j5 and kind = 'refund');
  assert pg_temp.notified(boss, 'payment_failed', j5) = 1 and pg_temp.notified(cara, 'payment_failed', j5) = 0;

  -- ---- customer cancels late: forfeit, nothing queued --------------------------------------
  j2 := pg_temp.checkout(cara, 'one_time', 'standard', soon, 'pi_c4');
  perform pg_temp.as_user(cara);
  r := public.confirm_cancellation(j2, 'too late', false);
  perform pg_temp.as_nobody();
  assert not (r ->> 'refunded')::boolean;
  assert (select count(*) from payment_tasks where job_id = j2) = 0, 'a forfeit queues nothing';
  assert (select count(*) = 1 and bool_and(status = 'succeeded' and amount = (select deposit_amount from jobs where id = j2))
          from payments where job_id = j2 and kind = 'forfeit') and (select count(*) from payments where job_id = j2 and kind = 'refund') = 0;

  -- ---- owner cancels: with and without refund ----------------------------------------------
  j3 := pg_temp.checkout(cara, 'one_time', 'standard', soon + interval '1 hour', 'pi_c5');
  j4 := pg_temp.checkout(cara, 'one_time', 'standard', far + interval '2 days', 'pi_c6');
  perform pg_temp.as_user(boss);
  r := public.owner_cancel_job(j3, true, 'we cannot make it');
  assert (r ->> 'refunded')::boolean;
  r := public.owner_cancel_job(j4, false, 'customer asked');
  perform pg_temp.fails(format('select public.owner_cancel_job(%L, true, ''again'')', j3), 'This clean is already finished or cancelled');
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 and bool_and(kind = 'refund' and stripe_intent_id = 'pi_c5' and amount = (select deposit_amount from jobs where id = j3))
          from payment_tasks where job_id = j3) and (select count(*) from payments where job_id = j3 and kind = 'refund' and status = 'pending') = 1,
    'owner cancel with refund: one refund task even inside the forfeit window';
  assert (select count(*) from payment_tasks where job_id = j4) = 0
     and (select count(*) from payments where job_id = j4 and kind = 'forfeit' and status = 'succeeded') = 1, 'owner cancel without refund: forfeit only';
  assert (select body like '%Your deposit will be refunded.' from notifications where user_id = cara and job_id = j3 and kind = 'job_cancelled');

  -- ---- customer no-show: forfeit, nothing queued -------------------------------------------
  j4 := pg_temp.checkout(cara, 'one_time', 'standard', far + interval '3 days', 'pi_c8');
  -- (window already started: 20261204000023 refuses a no-show before that)
  update jobs set crew_id = cleo, status = 'accepted', accepted_at = now(),
    scheduled_window = now() - interval '10 minutes', scheduled_end = now() + interval '3 hours' where id = j4;
  perform pg_temp.as_user(boss);
  perform public.report_no_show(j4, 'customer');
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' and cancel_reason = 'Customer no-show' from jobs where id = j4);
  assert (select count(*) from payment_tasks where job_id = j4) = 0
     and (select count(*) from payments where job_id = j4 and kind = 'forfeit' and status = 'succeeded') = 1
     and (select count(*) from payments where job_id = j4 and kind = 'refund') = 0, 'a no-show keeps the deposit';

  -- ---- whatever cancels a job cancels the charge still waiting for it ------------------------
  j4 := pg_temp.checkout(cara, 'one_time', 'standard', far + interval '4 days', 'pi_c9');
  perform pg_temp.to_review(j4);
  perform public.finalize_job(j4);
  assert (select status = 'queued' from payment_tasks where job_id = j4 and kind = 'balance');
  update jobs set status = 'cancelled' where id = j4; -- no RPC cancels a completed clean; the SQL editor can
  assert (select count(*) = 1 and bool_and(status = 'cancelled') from payment_tasks where job_id = j4 and kind = 'balance'), 'the queued balance is cancelled';
  assert (select status = 'cancelled' from payments where job_id = j4 and kind = 'balance');
  assert pg_temp.claim(j4, 'balance') is null, 'a cancelled balance is never charged';

  -- ---- jobs booked before the switch keep the simulated path, in a stripe database ------------
  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end, address, lat, lng,
                    estimated_price, deposit_amount, status, quote)
  values (dan, 'one_time', 'standard', far, far + interval '3 hours', 'Old booking', 42.25, -83.6, 100, 25, 'open', '{"cancel_free_hours": 48}')
  returning id into j4;
  assert (select payments_mode = 'simulated' from jobs where id = j4);
  perform pg_temp.as_user(dan);
  r := public.confirm_cancellation(j4, null, true);
  perform pg_temp.as_nobody();
  assert (select count(*) from payment_tasks where job_id = j4) = 0
     and (select count(*) = 1 and bool_and(status = 'succeeded' and amount = -25) from payments where job_id = j4 and kind = 'refund'),
    'a simulated job is refunded the simulated way';
  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end, address, lat, lng,
                    estimated_price, deposit_amount, status)
  values (dan, 'one_time', 'standard', far, far + interval '3 hours', 'Old booking', 42.25, -83.6, 100, 25, 'pending_review')
  returning id into j4;
  perform public.finalize_job(j4);
  assert (select count(*) from payment_tasks where job_id = j4) = 0 and (select balance_status is null from jobs where id = j4)
     and (select count(*) = 1 and bool_and(status = 'succeeded' and amount = 75) from payments where job_id = j4 and kind = 'balance');
  -- … and a stripe job keeps the stripe path after a switch back.
  j4 := pg_temp.checkout(cara, 'one_time', 'standard', far + interval '5 days', 'pi_c10');
  perform private.set_payments_mode('simulated');
  perform pg_temp.to_review(j4);
  perform public.finalize_job(j4);
  assert (select count(*) = 1 and bool_and(status = 'queued') from payment_tasks where job_id = j4 and kind = 'balance')
     and (select count(*) from payments where job_id = j4 and kind = 'balance' and status = 'succeeded') = 0,
    'a job paid by card is never "paid" by the simulator';
  perform private.set_payments_mode('stripe');
  perform pg_temp.put('j_cara_due', j4::text);
end $$;

-- ---------------------------------------------------------------------------
-- 8b. Who can read payment rows
-- ---------------------------------------------------------------------------
do $$
declare
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  cleo uuid := '9b000000-0000-4000-8000-000000000003';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  j uuid := pg_temp.getu('j_dan2'); js uuid; n int; n_all int;
begin
  perform pg_temp.as_nobody();
  assert (select crew_id = cleo and payments_mode = 'stripe' from jobs where id = j);
  select count(*) into n_all from payments where job_id = j;
  assert n_all >= 3 and exists (select 1 from payments where job_id = j and failure_message is not null)
     and exists (select 1 from payments where job_id = j and stripe_payment_intent_id is not null);
  -- A job from before the switch, same cleaner.
  insert into jobs (customer_id, crew_id, booking_type, service_tier, scheduled_window, address, status, estimated_price, deposit_amount)
  values (dan, cleo, 'one_time', 'standard', now() + interval '3 days', 'Old booking', 'accepted', 100, 25) returning id into js;
  insert into payments (job_id, customer_id, amount, kind) values (js, dan, 25, 'deposit');

  set local role authenticated;
  -- The cleaner: nothing from a card-paid job (no decline messages, no Stripe ids) …
  perform pg_temp.as_user(cleo);
  assert (select count(*) from payments where job_id = j) = 0, 'a cleaner must not read card payment rows';
  assert (select count(*) from payments where failure_message is not null or stripe_payment_intent_id is not null
                                           or stripe_refund_id is not null) = 0
     and (select count(*) from payment_owner_notes) = 0,
    'no decline message, Stripe id or owner note is readable by a cleaner';
  assert (select count(*) from payments p join jobs jj on jj.id = p.job_id where jj.payments_mode = 'stripe') = 0;
  -- … and simulated jobs exactly as before.
  assert (select count(*) from payments where job_id = js) = 1, 'a cleaner still sees a simulated job''s rows';
  assert (select count(*) from jobs where id = j) = 1, 'the job itself (with the payout) is still theirs to read';
  -- The customer: their own rows, with the message they need to act on.
  perform pg_temp.as_user(dan);
  assert (select count(*) from payments where job_id = j) = n_all and (select count(*) from payments where job_id = js) = 1;
  assert (select count(*) from payments where customer_id <> dan) = 0;
  assert (select count(*) from payments where job_id = j and kind = 'adjustment' and method_label = 'Paid offline') = 1
     and (select count(*) from payment_owner_notes) = 0, 'the customer sees that it was paid offline, never the owner''s note';
  -- Another customer: nothing. The owner: everything.
  perform pg_temp.as_user(cara);
  assert (select count(*) from payments where job_id in (j, js)) = 0;
  perform pg_temp.as_user(boss);
  assert (select count(*) from payments where job_id = j) = n_all;
  assert (select count(*) from payment_owner_notes n join payments p on p.id = n.payment_id where p.job_id = j) = 1, 'the owner reads the note';
  assert (select count(*) = 1 and bool_and(n.note = 'Paid cash on the day' and n.created_at is not null
                 and n.payment_id = (select id from payments where job_id = j and kind = 'adjustment'))
          from public.owner_payment_notes(j) n), 'owner_payment_notes returns the owner''s note for the clean';
  assert (select count(*) from public.owner_payment_notes(js)) = 0;
  perform pg_temp.as_user(dan);
  perform pg_temp.fails(format('select * from public.owner_payment_notes(%L)', j), 'Owners only');
  perform pg_temp.as_user(cleo);
  perform pg_temp.fails(format('select * from public.owner_payment_notes(%L)', j), 'Owners only');
  perform pg_temp.as_user(boss);
  perform pg_temp.denied('insert into public.payment_owner_notes (payment_id, note) select id, ''x'' from public.payments limit 1');
  perform pg_temp.denied('update public.payment_owner_notes set note = ''x'' where true');
  reset role;
  perform pg_temp.as_nobody();
  delete from jobs where id = js;
end $$;

-- ---------------------------------------------------------------------------
-- 9. Scope adjustments change the balance
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  cleo uuid := '9b000000-0000-4000-8000-000000000003';
  slot timestamptz := date_trunc('hour', now()) + interval '12 days';
  j uuid; j2 uuid; jb jobs%rowtype; adj uuid; t payment_tasks%rowtype; c jsonb;
begin
  perform pg_temp.as_nobody();
  -- More work: the balance is the new price less the deposit already paid.
  j := pg_temp.checkout(cara, 'one_time', 'standard', slot, 'pi_s1');
  select * into jb from jobs where id = j;
  update jobs set crew_id = cleo, status = 'in_progress', accepted_at = now(), started_at = now() where id = j;
  perform pg_temp.as_user(cleo);
  adj := public.request_scope_adjustment(j, jb.estimated_price + 40, 240, 'Much more to do than booked');
  perform pg_temp.as_user(cara);
  perform public.respond_scope_adjustment(adj, true);
  perform pg_temp.as_nobody();
  perform pg_temp.to_review(j);
  perform pg_temp.as_user(cara);
  perform public.review_job(j, true);
  perform pg_temp.as_nobody();
  assert (select amount = jb.estimated_price + 40 - jb.deposit_amount and status = 'queued' from payment_tasks where job_id = j and kind = 'balance'),
    'the balance follows the approved scope';
  assert (select amount = jb.estimated_price + 40 - jb.deposit_amount from payments where job_id = j and kind = 'balance' and status = 'pending');
  c := pg_temp.claim(j, 'balance');
  assert (c ->> 'amount_cents')::int = round((jb.estimated_price + 40 - jb.deposit_amount) * 100);
  perform public.pay_complete_payment_task((c ->> 'task_id')::uuid, true, 'pi_s1_bal', null, false);
  assert (select sum(amount) from payments where job_id = j and status = 'succeeded') = jb.estimated_price + 40, 'deposit + balance = the price';

  -- Less work than the deposit already paid: the difference goes back; nothing is charged.
  j2 := pg_temp.checkout(cara, 'one_time', 'standard', slot + interval '1 day', 'pi_s2');
  select * into jb from jobs where id = j2;
  update jobs set crew_id = cleo, status = 'in_progress', accepted_at = now(), started_at = now() where id = j2;
  perform pg_temp.as_user(cleo);
  adj := public.request_scope_adjustment(j2, jb.deposit_amount - 5, 30, 'Only one room needed');
  perform pg_temp.as_user(cara);
  perform public.respond_scope_adjustment(adj, true);
  perform pg_temp.as_nobody();
  perform pg_temp.to_review(j2);
  perform public.finalize_job(j2);
  assert (select balance_status = 'paid' from jobs where id = j2) and (select count(*) from payment_tasks where job_id = j2 and kind = 'balance') = 0;
  assert (select count(*) = 1 and bool_and(amount = 5 and stripe_intent_id = 'pi_s2' and status = 'queued')
          from payment_tasks where job_id = j2 and kind = 'refund'), 'the overpaid part of the deposit is queued for refund';
  assert (select count(*) = 1 and bool_and(amount = -5 and status = 'pending') from payments where job_id = j2 and kind = 'refund');
  c := pg_temp.claim(j2, 'refund');
  assert (c ->> 'amount_cents')::int = 500 and c ->> 'payment_intent_id' = 'pi_s2', 'a partial refund carries its own amount';
  -- A rejected request leaves the balance alone.
  j := pg_temp.checkout(cara, 'one_time', 'standard', slot + interval '2 days', 'pi_s3');
  select * into jb from jobs where id = j;
  update jobs set crew_id = cleo, status = 'in_progress', accepted_at = now(), started_at = now() where id = j;
  perform pg_temp.as_user(cleo);
  adj := public.request_scope_adjustment(j, jb.estimated_price + 99, 300, 'Extra');
  perform pg_temp.as_user(cara);
  perform public.respond_scope_adjustment(adj, false);
  perform pg_temp.as_nobody();
  perform pg_temp.to_review(j);
  perform public.finalize_job(j);
  assert (select amount = jb.estimated_price - jb.deposit_amount from payment_tasks where job_id = j and kind = 'balance');
end $$;

-- ---------------------------------------------------------------------------
-- 10. Recurring visits, with and without a card; credit redemption
-- ---------------------------------------------------------------------------
do $$
declare
  sue uuid := '9b000000-0000-4000-8000-000000000004';
  nik uuid := '9b000000-0000-4000-8000-000000000005';
  vic uuid := '9b000000-0000-4000-8000-000000000006';
  eve uuid := '9b000000-0000-4000-8000-000000000008';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  cleo uuid := '9b000000-0000-4000-8000-000000000003';
  slot timestamptz := date_trunc('hour', now()) + interval '8 days';
  js uuid; jn uuid; jv uuid; jc uuid; t payment_tasks%rowtype; c jsonb; r jsonb; f jsonb; req uuid := gen_random_uuid(); n int; v_dep numeric;
begin
  perform pg_temp.as_nobody();
  perform pg_temp.mk_subscriber(sue, 40);
  perform pg_temp.mk_subscriber(nik, 40);
  perform pg_temp.mk_subscriber(vic, 40);
  update profiles set recurring_paused = true where id = eve; -- booked in part 1; not part of this
  -- Sue and Vic agreed to later charges and have a card; Nik has neither.
  perform public.pay_set_customer(sue, 'cus_sue');
  perform public.pay_set_card(sue, 'visa', '4242', true);
  perform public.pay_set_customer(vic, 'cus_vic');
  perform public.pay_set_card(vic, 'mastercard', '5555', true);
  assert (select card_consent_at is not null from profiles where id = sue);
  delete from notifications where true;

  n := public.generate_recurring_visits();
  assert n = 2, format('two visits expected, got %s', n);
  select id into js from jobs where customer_id = sue and auto_generated;
  select id into jv from jobs where customer_id = vic and auto_generated;
  select deposit_amount into v_dep from jobs where id = js;
  assert v_dep > 0;
  assert (select payments_mode = 'stripe' and deposit_status = 'due' and status = 'open' and balance_status is null from jobs where id = js);
  assert (select count(*) = 1 and bool_and(kind = 'deposit_visit' and status = 'queued' and amount = v_dep and customer_id = sue)
          from payment_tasks where job_id = js), 'one deposit_visit task';
  assert (select count(*) = 1 and bool_and(status = 'pending' and amount = v_dep and method_label = 'Visa •••• 4242')
          from payments where job_id = js and kind = 'deposit'), 'the visit deposit is pending, not paid';
  assert pg_temp.notified(sue, 'visit_scheduled', js) = 1;
  -- Without a card: no visit, told once.
  assert (select count(*) from jobs where customer_id = nik and auto_generated) = 0, 'no visit without a card and consent';
  assert pg_temp.notified(nik, 'card_needed', null) = 1 and (select count(*) from notifications where kind = 'card_needed') = 1;
  assert public.generate_recurring_visits() = 0;
  assert pg_temp.notified(nik, 'card_needed', null) = 1, 'card_needed is sent once';
  -- A card without consent is not enough; consent without a Stripe customer is not enough.
  perform public.pay_set_customer(nik, 'cus_nik');
  perform public.pay_set_card(nik, 'visa', '1111', false);
  assert public.generate_recurring_visits() = 0, 'a card without consent is not enough';
  delete from private.stripe_customers where user_id = nik;
  perform public.pay_set_card(nik, 'visa', '1111', true);
  assert public.generate_recurring_visits() = 0, 'consent without a Stripe customer is not enough';
  perform public.pay_set_customer(nik, 'cus_nik');
  assert public.generate_recurring_visits() = 1;
  select id into jn from jobs where customer_id = nik and auto_generated;
  assert (select deposit_status = 'due' from jobs where id = jn) and (select count(*) from payment_tasks where job_id = jn and kind = 'deposit_visit') = 1;
  assert public.generate_recurring_visits() = 0 and (select count(*) from payment_tasks where kind = 'deposit_visit') = 3, 'running again books nothing twice';

  -- ---- the deposit is charged -------------------------------------------------------------
  t := pg_temp.task(js, 'deposit_visit');
  c := pg_temp.claim(js, 'deposit_visit');
  assert c ->> 'kind' = 'deposit_visit' and c ->> 'stripe_customer_id' = 'cus_sue' and (c ->> 'amount_cents')::int = round(v_dep * 100)
     and c ->> 'idempotency_key' = 'task:' || t.id || ':1';
  perform public.pay_complete_payment_task(t.id, true, 'pi_sue_visit', null, false);
  assert (select deposit_status = 'paid' and status = 'open' from jobs where id = js)
     and (select status = 'succeeded' and stripe_payment_intent_id = 'pi_sue_visit' from payments where job_id = js and kind = 'deposit');
  assert pg_temp.notified(sue, 'payment_succeeded', js) = 1;
  -- Cancelled in time afterwards: refunded against the visit's own intent.
  perform pg_temp.as_user(sue);
  r := public.confirm_cancellation(js, null, true);
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 and bool_and(amount = v_dep and stripe_intent_id = 'pi_sue_visit') from payment_tasks where job_id = js and kind = 'refund');

  -- ---- final failure cancels the visit -------------------------------------------------------
  update jobs set crew_id = cleo, status = 'accepted', accepted_at = now() where id = jn;
  delete from notifications where true;
  t := pg_temp.task(jn, 'deposit_visit');
  c := pg_temp.claim(jn, 'deposit_visit');
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  assert (select status = 'accepted' and deposit_status = 'failed' from jobs where id = jn), 'a first decline does not cancel the visit';
  assert (select status = 'queued' and next_attempt_at > now() + interval '23 hours' from payment_tasks where id = t.id);
  update payment_tasks set next_attempt_at = now() where id = t.id;
  c := pg_temp.claim(jn, 'deposit_visit');
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  update payment_tasks set next_attempt_at = now() where id = t.id;
  delete from notifications where true;
  c := pg_temp.claim(jn, 'deposit_visit');
  assert (c ->> 'attempt')::int = 3;
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  assert (select status = 'cancelled' and cancel_reason = 'Payment failed' and cancelled_at is not null from jobs where id = jn),
    'the visit is cancelled when its deposit finally fails';
  assert (select status = 'failed' and attempts = 3 from payment_tasks where id = t.id)
     and (select status = 'failed' from payments where job_id = jn and kind = 'deposit');
  assert pg_temp.notified(nik, 'payment_failed', jn) = 1 and pg_temp.notified(boss, 'payment_failed', jn) = 1
     and pg_temp.notified(nik, 'job_cancelled', jn) = 1 and pg_temp.notified(boss, 'job_cancelled', jn) = 1
     and pg_temp.notified(cleo, 'job_cancelled', jn) = 1, 'customer, owner and the assigned cleaner are told';
  assert (select count(*) from payment_tasks where job_id = jn and kind = 'refund') = 0 and (select count(*) from payments where job_id = jn and kind in ('refund', 'forfeit')) = 0,
    'nothing was taken, so nothing is refunded or forfeited';
  assert (select sum(amount) from payments where job_id = jn and status = 'succeeded') is null;
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', nik, jn), 'Nothing to retry'); -- cancelled
  assert public.generate_recurring_visits() = 0, 'the cancelled visit keeps its place in the cadence';

  -- ---- cancelled while the charge is with Stripe: charged-then-refunded, never kept ----------
  t := pg_temp.task(jv, 'deposit_visit');
  c := pg_temp.claim(jv, 'deposit_visit');
  perform pg_temp.as_user(vic);
  r := public.cancel_job(jv, 'away');
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' from jobs where id = jv);
  assert (select status = 'processing' from payment_tasks where id = t.id), 'a charge in flight is not pretended away';
  assert (select count(*) from payments where job_id = jv and kind in ('refund', 'forfeit')) = 0, 'no refund or forfeit for money not yet taken';
  perform public.pay_complete_payment_task(t.id, true, 'pi_vic_late', null, false);
  assert (select status = 'succeeded' and stripe_payment_intent_id = 'pi_vic_late' from payments where job_id = jv and kind = 'deposit');
  assert (select count(*) = 1 and bool_and(status = 'queued' and stripe_intent_id = 'pi_vic_late' and amount = (select deposit_amount from jobs where id = jv))
          from payment_tasks where job_id = jv and kind = 'refund'), 'money taken after the cancellation goes straight back';
  assert (select count(*) = 1 and bool_and(status = 'pending') from payments where job_id = jv and kind = 'refund');
  assert pg_temp.notified(vic, 'payment_succeeded', jv) = 0;
  -- The other way round: it fails after the cancellation — nobody is chased.
  -- Eve paid with a wallet in part 5b: consent and a Stripe customer, no card digits here.
  update profiles set recurring_paused = false, visit_weekday = 2, visit_window = 'morning' where id = eve;
  assert (select card_consent_at is not null and card_last4 is null from profiles where id = eve)
     and (public.pay_customer(eve)) ->> 'stripe_customer_id' = 'cus_eve';
  delete from jobs where customer_id = eve and auto_generated;
  assert public.generate_recurring_visits() = 1, 'a wallet customer''s visits are scheduled';
  select id into jc from jobs where customer_id = eve and auto_generated;
  t := pg_temp.task(jc, 'deposit_visit');
  c := pg_temp.claim(jc, 'deposit_visit');
  perform pg_temp.as_user(eve);
  perform public.cancel_job(jc, 'away');
  perform pg_temp.as_nobody();
  delete from notifications where true;
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  assert (select status = 'cancelled' from payment_tasks where id = t.id) and (select status = 'cancelled' from payments where job_id = jc and kind = 'deposit');
  assert (select count(*) from notifications where kind = 'payment_failed') = 0, 'nobody is asked to pay for a cancelled visit';
  -- A visit cancelled before its deposit was tried: the task is cancelled with it.
  delete from jobs where customer_id = eve and auto_generated;
  assert public.generate_recurring_visits() = 1;
  select id into jc from jobs where customer_id = eve and auto_generated;
  perform pg_temp.as_user(eve);
  perform public.cancel_job(jc, 'away');
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 and bool_and(status = 'cancelled') from payment_tasks where job_id = jc)
     and (select status = 'cancelled' from payments where job_id = jc and kind = 'deposit') and pg_temp.claim(jc, 'deposit_visit') is null,
    'cancelling a visit cancels its queued deposit';

  -- ---- credit redemption: nothing to pay now, a SetupIntent keeps the card for the balance ----
  update profiles set clean_credits = 1 where id = sue;
  r := public.pay_prepare_checkout(sue, req, pg_temp.payload(sue, 'credit_deep', 'deep', slot));
  assert r ->> 'intent_type' = 'setup' and (r ->> 'deposit_cents')::int = 0, r::text;
  assert (select clean_credits = 1 from profiles where id = sue), 'prepare must not spend the credit';
  perform public.pay_attach_checkout_intent(req, sue, 'seti_sue', 'cus_sue');
  f := public.pay_finalize_checkout(req, 'seti_sue', 500, 'visa', '4242');
  assert f ->> 'status' = 'amount_mismatch' and (select clean_credits = 1 from profiles where id = sue), 'a SetupIntent books only for 0';
  req := gen_random_uuid();
  r := public.pay_prepare_checkout(sue, req, pg_temp.payload(sue, 'credit_deep', 'deep', slot));
  perform public.pay_attach_checkout_intent(req, sue, 'seti_sue2', 'cus_sue');
  f := public.pay_finalize_checkout(req, 'seti_sue2', 0, 'visa', '4242');
  assert f ->> 'status' = 'booked', f::text;
  f := public.pay_finalize_checkout(req, 'seti_sue2', 0, 'visa', '4242');
  jc := (f ->> 'job_id')::uuid;
  assert (select clean_credits = 0 from profiles where id = sue), 'the credit is spent once, at booking';
  assert (select credits_redeemed = 1 and deposit_amount = 0 and deposit_status = 'paid' and payments_mode = 'stripe' from jobs where id = jc);
  assert (select count(*) = 1 and bool_and(amount = 0 and status = 'succeeded' and stripe_payment_intent_id is null) from payments where job_id = jc);
  -- Cancelling it gives the credit back and queues no refund (there is nothing to refund).
  perform pg_temp.as_user(sue);
  perform public.cancel_job(jc, null);
  perform pg_temp.as_nobody();
  assert (select clean_credits = 1 from profiles where id = sue) and (select count(*) from payment_tasks where job_id = jc) = 0;
end $$;

-- ---------------------------------------------------------------------------
-- 10b. Deleting an account does not cancel money owed back
-- ---------------------------------------------------------------------------
do $$
declare
  fay uuid := '9b000000-0000-4000-8000-000000000009';
  slot timestamptz := date_trunc('hour', now()) + interval '13 days';
  j uuid; jold uuid; c jsonb; n int; v_dep numeric; t_job uuid; t_orphan uuid;
begin
  perform pg_temp.as_nobody();
  -- Fay has an unbooked payment being refunded (pi_f2, from part 5) …
  select id into t_orphan from payment_tasks where stripe_intent_id = 'pi_f2' and kind = 'refund' and job_id is null
                                               and status in ('queued', 'processing');
  assert t_orphan is not null;
  update payment_tasks set status = 'queued' where id = t_orphan; -- an earlier batch claim may hold it
  -- … a cancelled booking whose deposit refund has not gone out yet …
  j := pg_temp.checkout(fay, 'baseline_deep', 'deep', slot, 'pi_f3');
  select deposit_amount into v_dep from jobs where id = j;
  perform pg_temp.as_user(fay);
  perform public.confirm_cancellation(j, null, true);
  perform pg_temp.as_nobody();
  select id into t_job from payment_tasks where job_id = j and kind = 'refund' and status = 'queued';
  assert t_job is not null;
  -- … and, on an older job, a charge still waiting and a refund already done.
  select id into jold from jobs where customer_id = fay and id <> j limit 1;
  insert into payment_tasks (job_id, customer_id, kind, amount) values (jold, fay, 'balance', 12);
  insert into payment_tasks (job_id, customer_id, kind, amount, status, stripe_intent_id) values (jold, fay, 'refund', 3, 'done', 'pi_f_done');

  delete from auth.users where id = fay;
  assert (select count(*) from profiles where id = fay) = 0 and (select count(*) from jobs where customer_id = fay) = 0;
  assert (select count(*) = 2 and bool_and(status = 'queued' and job_id is null and customer_id is null and kind = 'refund')
          from payment_tasks where id in (t_orphan, t_job)), 'refunds still owed must survive the account';
  assert (select amount = v_dep and stripe_intent_id = 'pi_f3' from payment_tasks where id = t_job);
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_f_done') = 0
     and (select count(*) from payment_tasks where kind = 'balance' and amount = 12) = 0,
    'charges and finished tasks go with the job';
  -- They are still paid out.
  select count(*) into n from public.pay_claim_payment_tasks(20) x
  where (x ->> 'task_id')::uuid in (t_orphan, t_job) and x ->> 'kind' = 'refund' and x -> 'customer_id' = 'null'::jsonb
    and x ->> 'payment_intent_id' in ('pi_f2', 'pi_f3') and (x ->> 'amount_cents')::int > 0 and x ->> 'idempotency_key' = 'refund:' || (x ->> 'task_id');
  assert n = 2, format('both surviving refunds are claimable, got %s', n);
  perform public.pay_complete_payment_task(t_job, true, 're_f3', null, false);
  perform public.pay_complete_payment_task(t_orphan, true, 're_f2', null, false);
  assert (select count(*) from payment_tasks where id in (t_orphan, t_job) and status = 'done') = 2;
end $$;

-- ---------------------------------------------------------------------------
-- 11. Webhook de-duplication, hand-off, totals
-- ---------------------------------------------------------------------------
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  j uuid := pg_temp.getu('j_cara_due'); o jsonb; n int; t payment_tasks%rowtype;
begin
  perform pg_temp.as_nobody();
  -- ---- stripe events ---------------------------------------------------------------------
  assert public.pay_record_stripe_event('evt_1', 'payment_intent.succeeded'), 'first delivery';
  assert not public.pay_record_stripe_event('evt_1', 'payment_intent.succeeded'), 'a replayed event is a duplicate';
  assert not public.pay_record_stripe_event('evt_1', 'something.else');
  assert public.pay_record_stripe_event('evt_2', null);
  assert (select count(*) from stripe_events) = 2;
  perform pg_temp.fails('select public.pay_record_stripe_event('''', ''x'')', 'Missing event id');
  -- A handler that failed gives the event back so Stripe's retry is processed.
  perform public.pay_forget_stripe_event('evt_1');
  assert public.pay_record_stripe_event('evt_1', 'payment_intent.succeeded');

  -- ---- totals: only succeeded rows are money ----------------------------------------------
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  perform pg_temp.as_nobody();
  assert (o ->> 'collected')::numeric =
         (select coalesce(sum(p.amount), 0) from payments p join jobs jj on jj.id = p.job_id
          where jj.payments_mode = 'stripe' and p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund'))
       + (select coalesce(sum(p.amount), 0) from payments p join jobs jj on jj.id = p.job_id
          where jj.payments_mode = 'stripe' and p.status = 'refunded' and p.kind = 'refund');
  assert exists (select 1 from payments where status = 'pending') and exists (select 1 from payments where status = 'failed')
     and exists (select 1 from payments where status = 'cancelled') and exists (select 1 from payments where status = 'refunded'),
    'the suite must have produced every status';
  assert (o ->> 'collected')::numeric <> (select sum(amount) from payments where kind in ('deposit', 'balance', 'adjustment', 'refund')),
    'collected must differ from the sum of all rows here';
  assert (o ->> 'unpaid_balances')::numeric =
         (select sum(t2.amount) from payment_tasks t2 join jobs j2 on j2.id = t2.job_id
          where t2.kind in ('balance', 'deposit_visit') and t2.status in ('queued', 'processing', 'failed') and j2.status <> 'cancelled');
  assert not exists (select 1 from jsonb_array_elements(o -> 'unpaid') u join jobs j2 on j2.id = (u ->> 'job_id')::uuid where j2.status = 'cancelled'),
    'cancelled cleans are not listed as unpaid';
  -- No job ever holds two live tasks of a kind, and no intent is recorded twice.
  assert not exists (select 1 from payment_tasks where job_id is not null and status in ('queued', 'processing', 'done')
                     group by job_id, kind having count(*) > 1);
  assert not exists (select 1 from payments where stripe_payment_intent_id is not null group by stripe_payment_intent_id having count(*) > 1);
  -- Every stripe job that is completed and settled has succeeded money equal to its price.
  assert not exists (
    select 1 from jobs j2
    where j2.payments_mode = 'stripe' and j2.status = 'completed' and j2.balance_status = 'paid' and j2.deposit_status = 'paid'
      and not exists (select 1 from payment_tasks t2 where t2.job_id = j2.id and t2.kind = 'refund')
      and (select coalesce(sum(p.amount), 0) from payments p where p.job_id = j2.id and p.status = 'succeeded') <> j2.estimated_price),
    'a settled clean must add up to its price';
  -- Every cancelled stripe job: nothing waiting to be charged.
  assert not exists (select 1 from payment_tasks t2 join jobs j2 on j2.id = t2.job_id
                     where j2.status = 'cancelled' and t2.kind in ('balance', 'deposit_visit') and t2.status = 'queued');
end $$;

-- Hand-off to /api/payments/run, with a stand-in for pg_net.
do $$
declare cara uuid := '9b000000-0000-4000-8000-000000000001'; j uuid := pg_temp.getu('j_cara_due'); t payment_tasks%rowtype;
begin
  perform pg_temp.as_nobody();
  perform pg_temp.fails($q$select private.set_payments_config('http://insecure.example/api/payments/run', 'a-long-enough-secret')$q$, 'The payments URL must start with https://');
  perform pg_temp.fails($q$select private.set_payments_config('https://app.example/api/payments/run', 'short')$q$, 'Use a secret of at least 16 characters');
  assert not private.kick_payments(), 'no config, no pg_net: a no-op';
  perform private.set_payments_config('https://app.example/api/payments/run', 'a-long-enough-secret');
  assert not private.kick_payments(), 'config but no pg_net: still a no-op';
  create schema net;
  create table net.calls (url text, headers jsonb, body jsonb);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
                                headers jsonb default '{}', timeout_milliseconds integer default 1000) returns bigint
  language plpgsql as $f$
  begin
    if url like '%boom%' then raise exception 'pg_net is down'; end if;
    insert into net.calls values (url, headers, body);
    return 1;
  end $f$;
  -- Queuing work kicks the route once per transaction, with the secret header.
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (cara, 'refund', 1, 'pi_kick_1'), (cara, 'refund', 1, 'pi_kick_2');
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (cara, 'refund', 1, 'pi_kick_3');
  assert (select count(*) = 1 and bool_and(url = 'https://app.example/api/payments/run' and headers ->> 'x-payments-secret' = 'a-long-enough-secret')
          from net.calls), 'one request per transaction, with the secret header';
  delete from payment_tasks where stripe_intent_id like 'pi_kick_%';
  delete from net.calls where true;
  -- The cron retry posts while something is due, and not otherwise.
  update payment_tasks set status = 'queued', next_attempt_at = now() where job_id = j and kind = 'balance';
  assert private.flush_payments(), 'the flush posts while a task is due';
  assert (select count(*) from net.calls) = 1;
  update payment_tasks set next_attempt_at = now() + interval '1 day' where status = 'queued';
  update payment_tasks set claimed_at = now() where status = 'processing';
  assert not private.flush_payments(), 'nothing due, nothing posted';
  assert (select count(*) from net.calls) = 1;
  select * into t from payment_tasks where job_id = j and kind = 'balance';
  update payment_tasks set status = 'processing', claimed_at = now() - interval '11 minutes' where id = t.id;
  assert private.flush_payments(), 'a stuck attempt is picked up again';
  assert (select count(*) from net.calls) = 2;
  -- A retry asked for by a person kicks at once.
  update payment_tasks set status = 'failed', schedule_step = 3 where id = t.id;
  perform set_config('clearsweep.payments_xid', '', true);
  perform public.pay_queue_balance_retry(cara, j);
  assert (select count(*) from net.calls) = 3;
  -- A broken hand-off never blocks the money path.
  perform private.set_payments_config('https://boom.example/api/payments/run', 'a-long-enough-secret');
  perform set_config('clearsweep.payments_xid', '', true);
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (cara, 'refund', 1, 'pi_kick_4');
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_kick_4') = 1 and (select count(*) from net.calls) = 3,
    'a failed hand-off must not lose the task';
  perform private.set_payments_config(null, null);
  assert (select count(*) from private.payments_config) = 0, 'clearing the config removes it';
  assert not private.kick_payments(), 'clearing the config stops the hand-off';
  drop schema net cascade;
  -- Old webhook ids are forgotten after 90 days.
  insert into stripe_events (id, type, received_at) values ('evt_old', 'x', now() - interval '91 days');
  perform private.flush_payments();
  assert (select count(*) from stripe_events where id = 'evt_old') = 0 and (select count(*) from stripe_events where id = 'evt_1') = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 12. An attempt nobody heard back from: re-claimed inside Stripe's idempotency window, parked after it
-- ---------------------------------------------------------------------------
do $$
declare
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '15 days';
  j uuid; j2 uuid; j3 uuid; t payment_tasks%rowtype; c jsonb; c2 jsonb; o jsonb; u jsonb; v_balance numeric;
  c_unknown constant text := 'Outcome unknown — check Stripe before retrying';
  c_refused constant text := 'The last charge may have gone through. It has to be checked in Stripe before it can be retried.';
begin
  perform pg_temp.as_nobody();
  j := pg_temp.checkout(dan, 'one_time', 'standard', slot, 'pi_u1');
  perform pg_temp.to_review(j);
  perform public.finalize_job(j);
  select estimated_price - deposit_amount into v_balance from jobs where id = j;
  delete from notifications where true;
  c := pg_temp.claim(j, 'balance');
  t := pg_temp.task(j, 'balance');
  assert (c ->> 'attempt')::int = 1 and t.attempt_started_at is not null and t.status = 'processing';
  -- 22 hours on, still no answer: the same attempt, the same key (Stripe replays its first answer).
  update payment_tasks set attempt_started_at = now() - interval '22 hours', claimed_at = now() - interval '11 minutes' where id = t.id;
  c2 := pg_temp.claim(j, 'balance');
  assert c2 = c, 'inside the window the attempt is repeated with the same key';
  assert (select attempt_started_at <= now() - interval '22 hours' from payment_tasks where id = t.id), 're-claiming does not restart the clock';
  -- Past 23 hours the key may be gone: never repeated automatically.
  update payment_tasks set attempt_started_at = now() - interval '23 hours 1 minute', claimed_at = now() - interval '11 minutes' where id = t.id;
  assert pg_temp.claim(j, 'balance') is null, 'a stale attempt must not be handed out again';
  t := pg_temp.task(j, 'balance');
  assert t.status = 'failed' and t.outcome_unknown and t.last_error = c_unknown and t.attempts = 1, 'parked for the owner';
  assert (select balance_status = 'checking' and status = 'completed' from jobs where id = j),
    'the customer''s screen reads "checking" as data, not from a sentence';
  assert (select status = 'failed' and stripe_payment_intent_id is null from payments where job_id = j and kind = 'balance');
  assert pg_temp.notified(boss, 'payment_failed', j) = 1 and pg_temp.notified(dan, 'payment_failed', j) = 0, 'the owner is told once; the customer is not chased';
  assert (select title = 'Check a payment in Stripe' from notifications where user_id = boss and job_id = j);
  -- A late "it failed" for a parked attempt proves nothing either way and changes nothing.
  perform public.pay_complete_payment_task(t.id, false, null, 'late decline', true);
  assert (select status = 'failed' and outcome_unknown and attempts = 1 and last_error = c_unknown from payment_tasks where id = t.id);
  -- Nothing brings it back by itself.
  update payment_tasks set next_attempt_at = now() - interval '3 days', claimed_at = now() - interval '2 days' where id = t.id;
  perform private.flush_payments();
  assert pg_temp.claim(j, 'balance') is null and (select status = 'failed' and attempts = 1 and tries = 2 from payment_tasks where id = t.id);
  assert pg_temp.notified(boss, 'payment_failed', j) = 1;
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  select x into u from jsonb_array_elements(o -> 'unpaid') x where x ->> 'job_id' = j::text;
  assert u ->> 'status' = 'checking' and (u ->> 'outcome_unknown')::boolean and u ->> 'last_error' = c_unknown
     and (u ->> 'amount')::numeric = v_balance, u::text;
  -- A plain retry is refused for everybody: it could charge a second time.
  perform pg_temp.fails(format('select public.owner_retry_payment(%L)', j), c_refused);
  perform pg_temp.as_nobody();
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', dan, j), c_refused);
  assert (select status = 'failed' and outcome_unknown from payment_tasks where id = t.id);
  -- Only the owner resolves it, and has to say what Stripe shows.
  perform pg_temp.as_user(dan);
  perform pg_temp.fails(format('select public.owner_resolve_unknown_payment(%L, false)', j), 'Owners only');
  perform pg_temp.as_user(boss);
  perform pg_temp.fails(format('select public.owner_resolve_unknown_payment(%L, null)', j), 'Say whether Stripe shows the payment');
  perform pg_temp.fails(format('select public.owner_resolve_unknown_payment(%L, true)', j), 'Enter the payment id from Stripe (it starts with pi_ or re_)');
  perform pg_temp.fails(format('select public.owner_resolve_unknown_payment(%L, true, ''yes it did'')', j), 'Enter the payment id from Stripe (it starts with pi_ or re_)');
  perform pg_temp.fails(format('select public.owner_resolve_unknown_payment(%L, false)', pg_temp.getu('j_dan')), 'Nothing to resolve on this clean');
  -- "Stripe shows nothing": a NEW attempt with a NEW key.
  perform public.owner_resolve_unknown_payment(j, false);
  perform pg_temp.as_nobody();
  t := pg_temp.task(j, 'balance');
  assert t.status = 'queued' and not t.outcome_unknown and t.next_attempt_at <= now() and (select balance_status = 'due' from jobs where id = j)
     and (select status = 'pending' and failure_message is null from payments where job_id = j and kind = 'balance');
  c2 := pg_temp.claim(j, 'balance');
  assert (c2 ->> 'attempt')::int = 2 and c2 ->> 'idempotency_key' = 'task:' || t.id || ':2' and c2 ->> 'idempotency_key' <> c ->> 'idempotency_key',
    'a confirmed retry never reuses the old key';
  assert (select attempt_started_at > now() - interval '1 minute' from payment_tasks where id = t.id), 'the new attempt has its own clock';
  perform public.pay_complete_payment_task(t.id, true, 'pi_u1_bal2', null, false);
  assert (select balance_status = 'paid' from jobs where id = j) and (select status = 'done' from payment_tasks where id = t.id);
  -- The first attempt had gone through after all (its webhook arrives): that second charge goes straight back.
  perform public.pay_complete_payment_task(t.id, true, 'pi_u1_bal1_late', null, false);
  perform public.pay_complete_payment_task(t.id, true, 'pi_u1_bal1_late', null, false);
  assert (select count(*) = 1 and bool_and(kind = 'refund' and status = 'queued' and job_id is null and amount = v_balance and customer_id = dan)
          from payment_tasks where stripe_intent_id = 'pi_u1_bal1_late'), 'a double charge is refunded in full, once';
  assert (select stripe_payment_intent_id = 'pi_u1_bal2' and status = 'succeeded' from payments where job_id = j and kind = 'balance');
  -- The payment already recorded, reported again: nothing.
  perform public.pay_complete_payment_task(t.id, true, 'pi_u1_bal2', null, false);
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_u1_bal2') = 0;

  -- "Stripe shows the charge": recorded with its id, nothing charged again. Parked by the cron sweep this time.
  j2 := pg_temp.checkout(dan, 'one_time', 'standard', slot + interval '1 day', 'pi_u2');
  perform pg_temp.to_review(j2);
  perform public.finalize_job(j2);
  c := pg_temp.claim(j2, 'balance');
  t := pg_temp.task(j2, 'balance');
  update payment_tasks set attempt_started_at = now() - interval '25 hours', claimed_at = now() - interval '25 hours' where id = t.id;
  perform private.flush_payments();
  assert (select status = 'failed' and outcome_unknown from payment_tasks where id = t.id), 'the cron sweep parks it too';
  assert (select balance_status = 'checking' from jobs where id = j2);
  perform pg_temp.as_user(boss);
  perform public.owner_resolve_unknown_payment(j2, true, ' pi_u2_found ');
  perform pg_temp.fails(format('select public.owner_resolve_unknown_payment(%L, false)', j2), 'Nothing to resolve on this clean');
  perform pg_temp.as_nobody();
  assert (select status = 'done' and not outcome_unknown from payment_tasks where id = t.id)
     and (select status = 'succeeded' and stripe_payment_intent_id = 'pi_u2_found' from payments where job_id = j2 and kind = 'balance')
     and (select balance_status = 'paid' from jobs where id = j2);
  assert pg_temp.claim(j2, 'balance') is null;
  assert (select sum(amount) from payments where job_id = j2 and status = 'succeeded') = (select estimated_price from jobs where id = j2);

  -- Parked, then the answer arrives by webhook (metadata.task_id): recorded like any success.
  j3 := pg_temp.checkout(dan, 'one_time', 'standard', slot + interval '2 days', 'pi_u3');
  perform pg_temp.to_review(j3);
  perform public.finalize_job(j3);
  c := pg_temp.claim(j3, 'balance');
  t := pg_temp.task(j3, 'balance');
  update payment_tasks set attempt_started_at = now() - interval '25 hours', claimed_at = now() - interval '25 hours' where id = t.id;
  perform private.park_unknown_tasks();
  -- Marked paid offline meanwhile, and then Stripe says it did charge: recorded and refunded.
  perform pg_temp.as_user(boss);
  perform public.owner_mark_paid_offline(j3, 'cash');
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' and not outcome_unknown from payment_tasks where id = t.id);
  perform public.pay_complete_payment_task(t.id, true, 'pi_u3_late', null, false);
  assert (select count(*) = 1 and bool_and(status = 'queued' and stripe_intent_id = 'pi_u3_late') from payment_tasks where job_id = j3 and kind = 'refund'),
    'paid offline and charged: the card charge is refunded';
  -- A failure reported for a parked task changes nothing (it is not processing).
  t := pg_temp.task(j2, 'balance');
  perform public.pay_complete_payment_task(t.id, false, null, 'late', true);
  assert (select status = 'done' and attempts = 2 from payment_tasks where id = t.id);
end $$;

-- ---------------------------------------------------------------------------
-- 13. Plan visits are priced from the baseline's address, not the editable profile
-- ---------------------------------------------------------------------------
do $$
declare
  mia uuid := '9b000000-0000-4000-8000-000000000010';
  hub record; b uuid; r record; fee numeric; n int;
begin
  perform pg_temp.as_nobody();
  select * into hub from hubs where active limit 1;
  b := pg_temp.mk_subscriber(mia, 40);
  -- An honest home about 20 miles from the hub, on the baseline and on the profile.
  update jobs set lat = hub.lat + 0.29, lng = hub.lng, address = '1 Far Road, Northfield, MI' where id = b;
  update profiles set lat = hub.lat + 0.29, lng = hub.lng, address = '1 Far Road, Northfield, MI' where id = mia;
  perform public.pay_set_customer(mia, 'cus_mia');
  perform public.pay_set_card(mia, 'visa', '4242', true);
  fee := (public.compute_quote('subscription_maintenance', 'standard', 1400, 3, 2, '{}', 'light', hub.lat + 0.29, hub.lng, null, 'essential') ->> 'travel_fee')::numeric;
  assert fee > 0, 'the honest address carries a travel fee';
  -- The customer, through the API, drags the pin onto the hub and renames the address.
  set local role authenticated;
  perform pg_temp.as_user(mia);
  update public.profiles set lat = hub.lat, lng = hub.lng, address = 'Next door to the hub' where id = mia;
  reset role;
  perform pg_temp.as_nobody();
  perform public.generate_recurring_visits();
  select * into r from jobs where customer_id = mia and auto_generated;
  assert r.id is not null, 'the visit is scheduled';
  assert r.travel_fee = fee and r.lat = hub.lat + 0.29 and r.lng = hub.lng and r.address = '1 Far Road, Northfield, MI',
    format('a moved pin must not change the visit: fee % (expected %), lat %, address %', r.travel_fee, fee, r.lat, r.address);
  assert (r.quote ->> 'travel_fee')::numeric = fee and r.deposit_amount = (r.quote ->> 'deposit')::numeric;
  -- And the other way round: a baseline outside the service area is not rescued by a pin inside it.
  delete from jobs where id = r.id;
  update jobs set lat = hub.lat + 2 where id = b;
  perform public.generate_recurring_visits();
  assert (select count(*) from jobs where customer_id = mia and auto_generated) = 0, 'service area is judged on the baseline address';
  update jobs set lat = null where id = b;
  perform public.generate_recurring_visits();
  assert (select count(*) from jobs where customer_id = mia and auto_generated) = 0, 'no baseline coordinates: no visit';
  update profiles set recurring_paused = true where id = mia;
end $$;

-- ---------------------------------------------------------------------------
-- 14. Deleting an account never deletes money state (whatever order the cascades run in)
-- ---------------------------------------------------------------------------
do $$
declare
  gil uuid := '9b000000-0000-4000-8000-00000000000a';
  hal uuid := '9b000000-0000-4000-8000-00000000000b';
  ida uuid := '9b000000-0000-4000-8000-00000000000c';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '16 days';
  jg uuid; jg2 uuid; j1 uuid; j2 uuid; j3 uuid; t1 uuid; t2 uuid; ti uuid; req uuid := gen_random_uuid();
  v_dep numeric; v_bal1 numeric; v_bal2 numeric; r jsonb; o jsonb; c jsonb; v_trigger text; n int;
begin
  perform pg_temp.as_nobody();
  -- Gil: a booking that has not started, deposit paid by card.
  jg := pg_temp.checkout(gil, 'baseline_deep', 'deep', slot, 'pi_g1');
  select deposit_amount into v_dep from jobs where id = jg;
  -- Hal: a finished clean whose balance is with Stripe right now (j1), a finished clean whose
  -- balance is still unpaid (j2), and a clean in progress with its deposit paid (j3).
  j1 := pg_temp.checkout(hal, 'baseline_deep', 'deep', slot, 'pi_h1');
  perform pg_temp.to_review(j1);
  perform public.finalize_job(j1);
  c := pg_temp.claim(j1, 'balance');
  t1 := (c ->> 'task_id')::uuid;
  select amount into v_bal1 from payment_tasks where id = t1;
  j2 := pg_temp.checkout(hal, 'one_time', 'standard', slot + interval '1 day', 'pi_h2');
  perform pg_temp.to_review(j2);
  perform public.finalize_job(j2);
  select id, amount into t2, v_bal2 from payment_tasks where job_id = j2 and kind = 'balance';
  update payment_tasks set next_attempt_at = now() + interval '1 hour' where id = t2;
  j3 := pg_temp.checkout(hal, 'one_time', 'standard', slot + interval '2 days', 'pi_h3');
  update jobs set status = 'in_progress', started_at = now() where id = j3;
  insert into payment_tasks (customer_id, kind, amount, stripe_intent_id) values (hal, 'refund', 1, 'pi_h_orphan');
  -- Ida: paid at Stripe, marked paid, never booked.
  r := public.pay_prepare_checkout(ida, req, pg_temp.payload(ida, 'baseline_deep', 'deep', slot));
  perform public.pay_attach_checkout_intent(req, ida, 'pi_i1', 'cus_ida');
  perform public.pay_mark_checkout_paid(req, 'pi_i1', (r ->> 'deposit_cents')::int, 'visa', '4242');
  delete from notifications where true;

  -- Force the worst cascade order: the foreign key that would null payment_tasks.customer_id
  -- is switched off for the deletion, so the tasks still point at the profile when the jobs go.
  select tg.tgname into v_trigger from pg_trigger tg join pg_constraint c2 on c2.oid = tg.tgconstraint
  where c2.conname = 'payment_tasks_customer_id_fkey' and tg.tgrelid = 'public.profiles'::regclass and tg.tgfoid = 'pg_catalog."RI_FKey_setnull_del"'::regproc;
  assert v_trigger is not null;
  execute format('alter table public.profiles disable trigger %I', v_trigger);
  delete from auth.users where id in (gil, hal);
  execute format('alter table public.profiles enable trigger %I', v_trigger);
  delete from auth.users where id = ida; -- and once in the ordinary order
  assert (select count(*) from profiles where id in (gil, hal, ida)) = 0 and (select count(*) from jobs where id in (jg, j1, j2, j3)) = 0;
  assert (select count(*) from payment_tasks where customer_id in (gil, hal, ida)) = 0
     and (select count(*) from payment_tasks where job_id in (jg, j1, j2, j3)) = 0, 'no task is left pointing at a deleted row';

  -- (a) the paid deposit of the booking that will not happen goes back.
  assert (select count(*) = 1 and bool_and(kind = 'refund' and status = 'queued' and job_id is null and customer_id is null and amount = v_dep)
          from payment_tasks where stripe_intent_id = 'pi_g1'), 'a paid deposit on an unstarted booking is refunded when the account goes';
  assert (select status = 'queued' and customer_id is null from payment_tasks where stripe_intent_id = 'pi_h_orphan'), 'a refund already owed stays owed';
  -- A clean already under way keeps its deposit.
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_h3') = 0;
  -- The marked-paid checkout that was never booked goes back too.
  assert (select count(*) = 1 and bool_and(kind = 'refund' and status = 'queued' and round(amount * 100) = (r ->> 'deposit_cents')::int)
          from payment_tasks where stripe_intent_id = 'pi_i1'), 'a paid, unbooked checkout is refunded when the account goes';
  -- (b) the charge that is with Stripe is still there, detached, and is not handed out again.
  assert (select status = 'processing' and job_id is null and customer_id is null and payment_id is null and kind = 'balance' and amount = v_bal1
          from payment_tasks where id = t1), 'a charge in flight must survive the deletion';
  update payment_tasks set claimed_at = now() - interval '11 minutes' where id = t1;
  assert (select count(*) from public.pay_claim_payment_tasks(20) x where (x ->> 'task_id')::uuid in (t1, t2)) = 0,
    'a charge with nobody left to charge is never attempted again';
  -- While it is with Stripe it is shown, but it cannot be written off.
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert (select count(*) = 1 and bool_and(x ->> 'status' = 'processing' and (x ->> 'can_write_off')::boolean is false)
          from jsonb_array_elements(o -> 'unpaid_detached') x where (x ->> 'task_id')::uuid = t1), (o -> 'unpaid_detached')::text;
  assert (select bool_and((x ->> 'can_write_off')::boolean) from jsonb_array_elements(o -> 'unpaid_detached') x where (x ->> 'task_id')::uuid = t2);
  perform pg_temp.fails(format('select public.owner_write_off_payment(%L)', t1),
    'This charge is still with Stripe. It can be written off once its result is known.');
  perform pg_temp.as_nobody();
  assert (select status = 'processing' from payment_tasks where id = t1);
  -- Its late success is recorded and refunded in full — not "Payment task not found".
  perform public.pay_complete_payment_task(t1, true, 'pi_h1_bal_late', null, false);
  perform public.pay_complete_payment_task(t1, true, 'pi_h1_bal_late', null, false);
  assert (select status = 'done' and stripe_intent_id = 'pi_h1_bal_late' from payment_tasks where id = t1);
  assert (select count(*) = 1 and bool_and(status = 'queued' and job_id is null and amount = v_bal1)
          from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_h1_bal_late'), 'money taken after the account was deleted goes straight back, once';
  -- A second, different charge reported for it (two attempts both went through): refunded as well.
  perform public.pay_complete_payment_task(t1, true, 'pi_h1_bal_second', null, false);
  perform public.pay_complete_payment_task(t1, true, 'pi_h1_bal_second', null, false);
  assert (select count(*) = 1 and bool_and(status = 'queued' and amount = v_bal1) from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_h1_bal_second');
  assert (select count(*) from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_h1_bal_late') = 1;
  -- (c) the unpaid balance of a finished clean stays on the owner's list, to write off.
  assert (select status = 'failed' and job_id is null and customer_id is null and amount = v_bal2
                 and last_error = 'The account was deleted before this was paid' from payment_tasks where id = t2);
  assert pg_temp.notified(boss, 'payment_failed', null) >= 1
     and (select count(*) from notifications where user_id = boss and title = 'An unpaid amount was left behind') = 1;
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert (select count(*) = 1 and bool_and((x ->> 'amount')::numeric = v_bal2 and x ->> 'kind' = 'balance' and x ->> 'status' = 'failed')
          from jsonb_array_elements(o -> 'unpaid_detached') x where (x ->> 'task_id')::uuid = t2), (o -> 'unpaid_detached')::text;
  perform pg_temp.fails(format('select public.owner_write_off_payment(%L)', t1), 'Nothing to write off'); -- that one was paid and refunded
  perform public.owner_write_off_payment(t2);
  perform pg_temp.fails(format('select public.owner_write_off_payment(%L)', t2), 'Nothing to write off');
  o := public.owner_overview();
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' and last_error like '%Written off' from payment_tasks where id = t2)
     and not exists (select 1 from jsonb_array_elements(o -> 'unpaid_detached') x where (x ->> 'task_id')::uuid = t2);
  update payment_tasks set next_attempt_at = now() - interval '1 day' where id = t2;
  assert (select count(*) from public.pay_claim_payment_tasks(20) x where (x ->> 'task_id')::uuid = t2) = 0;
end $$;

-- A detached charge that turns out to have failed, and one nobody ever hears about.
do $$
declare
  ida uuid := '9b000000-0000-4000-8000-00000000000c';  -- deleted above; a fresh account with the same id
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '17 days';
  j uuid; t uuid; c jsonb; o jsonb;
begin
  perform pg_temp.as_nobody();
  insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values (ida, 'ida2@example.invalid', now(), '{"full_name":"Ida Again"}');
  j := pg_temp.checkout(ida, 'baseline_deep', 'deep', slot, 'pi_i2');
  perform pg_temp.to_review(j);
  perform public.finalize_job(j);
  c := pg_temp.claim(j, 'balance');
  t := (c ->> 'task_id')::uuid;
  delete from auth.users where id = ida;
  perform public.pay_complete_payment_task(t, false, null, 'Your card was declined.', true);
  assert (select status = 'failed' and job_id is null and last_error = 'Your card was declined.' from payment_tasks where id = t),
    'a declined charge of a deleted account is kept for the owner, not retried';
  update payment_tasks set next_attempt_at = now() - interval '5 days' where id = t;
  assert (select count(*) from public.pay_claim_payment_tasks(20) x where (x ->> 'task_id')::uuid = t) = 0;
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  assert exists (select 1 from jsonb_array_elements(o -> 'unpaid_detached') x where (x ->> 'task_id')::uuid = t);
  perform public.owner_write_off_payment(t);
  perform pg_temp.as_nobody();
  -- Even written off: if Stripe later says it did charge, the money is recorded and refunded.
  perform public.pay_complete_payment_task(t, true, 'pi_i2_bal_late', null, false);
  assert (select count(*) from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_i2_bal_late' and status = 'queued') = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 15. A clean never keeps more than its price; amounts under 50 cents are waived
-- ---------------------------------------------------------------------------
do $$
declare
  jon uuid := '9b000000-0000-4000-8000-00000000000d';
  kim uuid := '9b000000-0000-4000-8000-00000000000e';
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  slot timestamptz := date_trunc('hour', now()) + interval '18 days';
  jj uuid; jk uuid; jd uuid; jw uuid; t payment_tasks%rowtype; c jsonb; r jsonb; f jsonb; req uuid := gen_random_uuid();
  v_dep numeric; v_price numeric; old_pct numeric;
begin
  perform pg_temp.as_nobody();
  perform pg_temp.mk_subscriber(jon, 40);
  perform pg_temp.mk_subscriber(kim, 40);
  perform public.pay_set_customer(jon, 'cus_jon'); perform public.pay_set_card(jon, 'visa', '4242', true);
  perform public.pay_set_customer(kim, 'cus_kim'); perform public.pay_set_card(kim, 'visa', '4242', true);
  perform public.generate_recurring_visits();
  select id, deposit_amount into jj, v_dep from jobs where customer_id = jon and auto_generated;
  select id into jk from jobs where customer_id = kim and auto_generated;
  assert jj is not null and jk is not null and v_dep > 25;

  -- Jon: the deposit was declined and is waiting to be retried when the price is approved
  -- below it. The retry collects the price, not the deposit.
  t := pg_temp.task(jj, 'deposit_visit'); c := pg_temp.claim(jj, 'deposit_visit');
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  v_price := v_dep - 20;
  update jobs set estimated_price = v_price where id = jj; -- what an approved scope reduction does
  perform pg_temp.to_review(jj);
  perform pg_temp.as_user(jon); perform public.review_job(jj, true); perform pg_temp.as_nobody();
  assert (select amount = v_price and status = 'queued' from payment_tasks where id = t.id), 'an uncollected deposit shrinks to the final price';
  assert (select amount = v_price from payments where job_id = jj and kind = 'deposit');
  assert (select count(*) from payment_tasks where job_id = jj and kind in ('balance', 'refund')) = 0 and (select balance_status = 'paid' from jobs where id = jj);
  update payment_tasks set next_attempt_at = now() where id = t.id;
  c := pg_temp.claim(jj, 'deposit_visit');
  assert (c ->> 'amount_cents')::int = round(v_price * 100) and (c ->> 'attempt')::int = 2;
  perform public.pay_complete_payment_task(t.id, true, 'pi_jon_dep', null, false);
  assert (select sum(amount) from payments where job_id = jj and status = 'succeeded') = v_price
     and (select count(*) from payment_tasks where job_id = jj and kind = 'refund') = 0, 'exactly the price is collected';

  -- Kim: the deposit charge is already with Stripe when the price is approved below it, and
  -- then succeeds for the full deposit. The difference goes back.
  select deposit_amount into v_dep from jobs where id = jk;
  t := pg_temp.task(jk, 'deposit_visit'); c := pg_temp.claim(jk, 'deposit_visit');
  v_price := v_dep - 20;
  update jobs set estimated_price = v_price where id = jk;
  perform pg_temp.to_review(jk);
  perform pg_temp.as_user(kim); perform public.review_job(jk, true); perform pg_temp.as_nobody();
  assert (select amount = v_dep and status = 'processing' from payment_tasks where id = t.id), 'a charge in flight is not edited';
  perform public.pay_complete_payment_task(t.id, true, 'pi_kim_dep', null, false);
  perform public.pay_complete_payment_task(t.id, true, 'pi_kim_dep', null, false);
  assert (select count(*) = 1 and bool_and(amount = 20 and stripe_intent_id = 'pi_kim_dep' and status = 'queued')
          from payment_tasks where job_id = jk and kind = 'refund'), 'a late deposit above the final price is trimmed by a refund';
  assert (select count(*) = 1 and bool_and(amount = -20 and status = 'pending') from payments where job_id = jk and kind = 'refund');
  assert (select sum(amount) from payments where job_id = jk and (status = 'succeeded' or (kind = 'refund' and status = 'pending'))) = v_price;

  -- A balance under 50 cents cannot be charged: waived, the clean is settled.
  jd := pg_temp.checkout(dan, 'one_time', 'standard', slot, 'pi_w1');
  update jobs set estimated_price = deposit_amount + 0.30 where id = jd;
  perform pg_temp.to_review(jd);
  perform public.finalize_job(jd);
  assert (select balance_status = 'paid' from jobs where id = jd) and (select count(*) from payment_tasks where job_id = jd) = 0,
    'a 30-cent balance must not become a charge that can only fail';
  assert (select count(*) = 1 and bool_and(amount = 0.30 and status = 'cancelled' and method_label = 'Waived (under $0.50)')
          from payments where job_id = jd and kind = 'balance');
  assert (select sum(amount) from payments where job_id = jd and status = 'succeeded') = (select deposit_amount from jobs where id = jd);
  -- Exactly 50 cents is charged.
  jd := pg_temp.checkout(dan, 'one_time', 'standard', slot + interval '1 day', 'pi_w2');
  update jobs set estimated_price = deposit_amount + 0.50 where id = jd;
  perform pg_temp.to_review(jd);
  perform public.finalize_job(jd);
  assert (select amount = 0.50 and status = 'queued' from payment_tasks where job_id = jd and kind = 'balance') and (select balance_status = 'due' from jobs where id = jd);

  -- A deposit under 50 cents at checkout: a SetupIntent, nothing charged, the deposit waived.
  select deposit_pct into old_pct from rate_card where id = 1;
  update rate_card set deposit_pct = 0.001 where id = 1;
  r := public.pay_prepare_checkout(dan, req, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '2 days'));
  assert (r ->> 'deposit')::numeric between 0.01 and 0.49 and (r ->> 'deposit_cents')::int = 0 and r ->> 'intent_type' = 'setup', r::text;
  assert (public.pay_checkout(dan, req)) ->> 'deposit_cents' = '0';
  perform public.pay_attach_checkout_intent(req, dan, 'seti_w3', 'cus_dan');
  f := public.pay_finalize_checkout(req, 'seti_w3', 0, 'visa', '4242');
  assert f ->> 'status' = 'booked', f::text;
  jw := (f ->> 'job_id')::uuid;
  update rate_card set deposit_pct = old_pct where id = 1;
  assert (select deposit_status = 'paid' and deposit_amount = (r ->> 'deposit')::numeric from jobs where id = jw);
  assert (select count(*) = 1 and bool_and(status = 'cancelled' and method_label = 'Waived (under $0.50)' and stripe_payment_intent_id is null)
          from payments where job_id = jw), 'a waived deposit is shown but never counted as paid';
  -- Cancelled in time: there is nothing to refund and nothing is queued.
  perform pg_temp.as_user(dan);
  perform public.confirm_cancellation(jw, null, true);
  perform pg_temp.as_nobody();
  assert (select count(*) from payment_tasks where job_id = jw) = 0 and (select count(*) from payments where job_id = jw and kind in ('refund', 'forfeit')) = 0;
end $$;

-- ---------------------------------------------------------------------------
-- 16. A forfeit that could not be collected is shown to the owner; customer retries are capped
-- ---------------------------------------------------------------------------
do $$
declare
  lee uuid := '9b000000-0000-4000-8000-00000000000f';
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  cleo uuid := '9b000000-0000-4000-8000-000000000003';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '21 days';
  jl uuid; j uuid; t payment_tasks%rowtype; c jsonb; o jsonb; v_dep numeric; i int;
  c_limit constant text := 'That''s the limit for today. Please contact BrightClean and we''ll sort it out.';
begin
  perform pg_temp.as_nobody();
  perform pg_temp.mk_subscriber(lee, 40);
  perform public.pay_set_customer(lee, 'cus_lee'); perform public.pay_set_card(lee, 'visa', '4242', true);
  perform public.generate_recurring_visits();
  select id, deposit_amount into jl, v_dep from jobs where customer_id = lee and auto_generated;
  -- The deposit is declined and waiting for its retry; the customer cancels two hours before.
  t := pg_temp.task(jl, 'deposit_visit'); c := pg_temp.claim(jl, 'deposit_visit');
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  update jobs set scheduled_window = now() + interval '2 hours', scheduled_end = now() + interval '5 hours' where id = jl;
  perform pg_temp.as_user(lee);
  perform public.confirm_cancellation(jl, 'changed my mind', false);
  perform pg_temp.as_nobody();
  assert (select status = 'cancelled' from jobs where id = jl) and (select status = 'cancelled' from payment_tasks where id = t.id);
  assert (select count(*) = 1 and bool_and(status = 'cancelled' and amount = v_dep and method_label = 'Not collected')
          from payments where job_id = jl and kind = 'forfeit'), 'the forfeit that was not collected is on record';
  assert (select coalesce(sum(amount), 0) from payments where job_id = jl and status = 'succeeded') = 0, 'and nothing is counted as paid';
  assert (select count(*) from payment_tasks where job_id = jl and status in ('queued', 'processing') and kind <> 'cancel_fee') = 0,
    'it is never charged automatically';
  -- 20261204000022: nothing was kept, so the late-cancellation fee of the clean's terms is what is charged.
  assert (select count(*) = 1 and bool_and(status = 'queued' and amount = (select late_cancel_fee from jobs where id = jl))
          from payment_tasks where job_id = jl and kind = 'cancel_fee'), 'the late fee, and only the late fee, is queued';
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 and bool_and((x ->> 'amount')::numeric = v_dep and (x ->> 'customer_id')::uuid = lee and x ->> 'cancel_reason' = 'changed my mind')
          from jsonb_array_elements(o -> 'uncollected_forfeits') x where (x ->> 'job_id')::uuid = jl), (o -> 'uncollected_forfeits')::text;
  -- A collected forfeit, and a refund, are not on that list.
  assert not exists (select 1 from jsonb_array_elements(o -> 'uncollected_forfeits') x join payments p on p.job_id = (x ->> 'job_id')::uuid
                     where p.kind = 'forfeit' and p.status = 'succeeded');

  -- ---- the customer's own retry: three in 24 hours per clean -------------------------------
  j := pg_temp.checkout(dan, 'one_time', 'standard', slot, 'pi_r1');
  perform pg_temp.to_review(j);
  perform public.finalize_job(j);
  for i in 1..3 loop
    t := pg_temp.task(j, 'balance'); c := pg_temp.claim(j, 'balance');
    perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
    perform public.pay_queue_balance_retry(dan, j);
  end loop;
  t := pg_temp.task(j, 'balance'); c := pg_temp.claim(j, 'balance');
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', dan, j), c_limit);
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', dan, j), c_limit);
  t := pg_temp.task(j, 'balance');
  assert t.attempts = 4 and t.status = 'queued' and t.next_attempt_at > now() + interval '23 hours' and cardinality(t.customer_retries) = 3,
    'a refused retry changes nothing: the task waits for its scheduled attempt';
  -- The owner is not limited.
  perform pg_temp.as_user(boss);
  perform public.owner_retry_payment(j);
  perform pg_temp.as_nobody();
  assert (select next_attempt_at <= now() from payment_tasks where id = t.id);
  -- A day later the customer may try again.
  c := pg_temp.claim(j, 'balance');
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  update payment_tasks set customer_retries = array[now() - interval '25 hours', now() - interval '23 hours', now() - interval '22 hours'] where id = t.id;
  perform public.pay_queue_balance_retry(dan, j);
  perform public.pay_complete_payment_task((pg_temp.claim(j, 'balance') ->> 'task_id')::uuid, false, null, 'Your card was declined.', true);
  perform pg_temp.fails(format('select public.pay_queue_balance_retry(%L, %L)', dan, j), c_limit);
end $$;

-- ---------------------------------------------------------------------------
-- 17. Stuck money is never silent: paid-but-unbooked checkouts, refunds that fail for good
-- ---------------------------------------------------------------------------
do $$
declare
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '23 days';
  req1 uuid := gen_random_uuid(); req2 uuid := gen_random_uuid(); req3 uuid := gen_random_uuid();
  p jsonb; r jsonb; n int; t uuid; c jsonb;
begin
  perform pg_temp.as_nobody();
  delete from notifications where true;
  -- Dan's balance from section 16 is still failed, and since 20261203000021 a customer with a
  -- failed charge cannot book again. Asserted once here, then the debt is settled.
  p := pg_temp.payload(dan, 'one_time', 'standard', slot);
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, %L, %L::jsonb)', dan, gen_random_uuid(), p),
    'A payment on one of your cleans didn''t go through. Update your card and retry it from that clean before booking another.');
  update payment_tasks set status = 'cancelled' where customer_id = dan and kind = 'balance' and status in ('queued', 'failed');
  update jobs set balance_status = 'paid' where customer_id = dan and balance_status = 'failed';
  -- ---- marked paid, the finalize call never arrived: the sweep books it ---------------------
  p := pg_temp.payload(dan, 'one_time', 'standard', slot);
  r := public.pay_prepare_checkout(dan, req1, p);
  perform public.pay_attach_checkout_intent(req1, dan, 'pi_p1', 'cus_dan');
  perform public.pay_mark_checkout_paid(req1, 'pi_wrong', (r ->> 'deposit_cents')::int, 'visa', '4242');
  assert (select status = 'open' from checkout_sessions where id = req1), 'only the session''s own intent marks it paid';
  perform public.pay_mark_checkout_paid(req1, 'pi_p1', (r ->> 'deposit_cents')::int, 'Visa', '4242');
  perform public.pay_mark_checkout_paid(req1, 'pi_p1', (r ->> 'deposit_cents')::int, 'Visa', '4242');
  assert (select status = 'paid' and paid_at is not null and paid_amount_cents = (r ->> 'deposit_cents')::int and paid_brand = 'visa' and paid_last4 = '4242'
          from checkout_sessions where id = req1);
  assert (public.pay_checkout(dan, req1)) ->> 'status' = 'paid' and (public.pay_checkout(dan, req1)) ->> 'stripe_payment_intent_id' = 'pi_p1';
  -- A paid checkout cannot be restarted or re-pointed.
  perform pg_temp.fails(format('select public.pay_prepare_checkout(%L, %L, %L)', dan, req1, p),
    'This checkout has ended. Review your booking and try again.', 'CS006');
  perform pg_temp.fails(format('select public.pay_attach_checkout_intent(%L, %L, ''pi_p1b'', ''cus_dan'')', req1, dan), 'Checkout not found');
  perform private.flush_payments();
  assert (select status = 'paid' from checkout_sessions where id = req1), 'left alone for the first 15 minutes';
  update checkout_sessions set paid_at = now() - interval '16 minutes' where id = req1;
  perform private.flush_payments();
  assert (select status = 'booked' and job_id is not null from checkout_sessions where id = req1), 'the sweep finishes the booking';
  assert (select count(*) = 1 and bool_and(payments_mode = 'stripe' and deposit_status = 'paid') from jobs where customer_id = dan and booking_request_id = req1);
  assert (select p.stripe_payment_intent_id = 'pi_p1' and p.status = 'succeeded' and p.method_label = 'Visa •••• 4242' from payments p
          join jobs j on j.id = p.job_id where j.booking_request_id = req1 and p.kind = 'deposit');
  assert (select count(*) from notifications where title = 'A paid checkout was not booked') = 0, 'a recovered booking needs no alarm';
  -- The route's own finalize arriving afterwards changes nothing.
  assert (public.pay_finalize_checkout(req1, 'pi_p1', (r ->> 'deposit_cents')::int, 'visa', '4242')) ->> 'status' = 'booked'
     and (select count(*) from jobs where booking_request_id = req1) = 1;

  -- ---- paid, but it can no longer be booked: refunded, and the owner is told once --------------
  r := public.pay_prepare_checkout(dan, req2, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '1 day'));
  perform public.pay_attach_checkout_intent(req2, dan, 'pi_p2', 'cus_dan');
  perform public.pay_mark_checkout_paid(req2, 'pi_p2', (r ->> 'deposit_cents')::int, 'visa', '4242');
  update checkout_sessions set paid_at = now() - interval '16 minutes',
    payload = payload || jsonb_build_object('p_scheduled_window', now() - interval '2 hours', 'p_scheduled_end', now() + interval '1 hour')
  where id = req2;
  perform private.flush_payments();
  perform private.flush_payments();
  assert (select status = 'failed' and fail_status = 'quote_changed' from checkout_sessions where id = req2);
  assert (select count(*) = 1 and bool_and(status in ('queued', 'processing') and round(amount * 100) = (r ->> 'deposit_cents')::int)
          from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_p2'), 'the refund is queued by the sweep';
  assert (select count(*) from jobs where booking_request_id = req2) = 0;
  assert (select count(*) = 1 and bool_and(body like '%could no longer be booked. Do not refund it in Stripe yourself: the app is refunding it.')
          from notifications where user_id = boss and title = 'A paid checkout was not booked'), 'the owner is told once, and told not to refund by hand';

  -- ---- paid, and finalizing keeps failing for a reason nobody planned for: told once, tried again ---
  delete from notifications where true;
  r := public.pay_prepare_checkout(dan, req3, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '2 days'));
  perform public.pay_attach_checkout_intent(req3, dan, 'pi_p3', 'cus_dan');
  perform public.pay_mark_checkout_paid(req3, 'pi_p3', (r ->> 'deposit_cents')::int, null, null);
  update checkout_sessions set paid_at = now() - interval '16 minutes', payload = payload || '{"p_sqft": "lots"}' where id = req3;
  perform private.flush_payments();
  perform private.flush_payments();
  assert (select status = 'paid' and alerted_at is not null from checkout_sessions where id = req3), 'still paid: nothing is lost or refunded on an unexpected error';
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_p3') = 0 and (select count(*) from jobs where booking_request_id = req3) = 0;
  assert (select count(*) = 1 and bool_and(body like '%has not gone through yet. Do not refund it in Stripe yourself: the app refunds it if it cannot be booked within 24 hours.')
          from notifications where user_id = boss and title = 'A paid checkout was not booked'), 'one alert, however many sweeps';
  -- Once whatever was wrong is put right, the next sweep books it.
  update checkout_sessions set payload = payload || '{"p_sqft": 1200}' where id = req3;
  perform private.flush_payments();
  assert (select status = 'booked' from checkout_sessions where id = req3) and (select count(*) from jobs where booking_request_id = req3) = 1;
  assert (select count(*) from notifications where title = 'A paid checkout was not booked') = 1;

  -- ---- a refund with no job that fails for good: the owner is told once -----------------------
  delete from notifications where true;
  select id into t from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_p2';
  update payment_tasks set status = 'queued', next_attempt_at = now() where id = t;
  select x into c from public.pay_claim_payment_tasks(20) x where (x ->> 'task_id')::uuid = t;
  assert c ->> 'payment_intent_id' = 'pi_p2' and c -> 'job_id' = 'null'::jsonb;
  perform public.pay_complete_payment_task(t, false, null, 'This charge has been disputed.', false);
  perform public.pay_complete_payment_task(t, false, null, 'This charge has been disputed.', false);
  assert (select status = 'failed' from payment_tasks where id = t);
  assert (select count(*) = 1 and bool_and(job_id is null) from notifications where user_id = boss and kind = 'payment_failed' and title = 'A refund could not be sent'),
    'a refund that fails for good reaches the owner, once';
  assert (select count(*) from notifications where user_id = dan and kind = 'payment_failed') = 0;
end $$;

-- ---------------------------------------------------------------------------
-- 17b. Money that went back in Stripe never books; a day-old paid checkout is refunded, not booked
-- ---------------------------------------------------------------------------
do $$
declare
  dan uuid := '9b000000-0000-4000-8000-000000000002';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  slot timestamptz := date_trunc('hour', now()) + interval '26 days';
  ra uuid := gen_random_uuid(); rb uuid := gen_random_uuid(); rc uuid := gen_random_uuid(); rd uuid := gen_random_uuid(); re uuid := gen_random_uuid();
  r jsonb; f jsonb; f2 jsonb; v_cents int;
begin
  perform pg_temp.as_nobody();
  delete from notifications where true;
  -- ---- the owner refunded the whole payment in Stripe: the route reports that Stripe holds 0 ----
  r := public.pay_prepare_checkout(dan, ra, pg_temp.payload(dan, 'one_time', 'standard', slot));
  v_cents := (r ->> 'deposit_cents')::int;
  perform public.pay_attach_checkout_intent(ra, dan, 'pi_g1r', 'cus_dan');
  perform public.pay_mark_checkout_paid(ra, 'pi_g1r', v_cents, 'visa', '4242');
  f := public.pay_finalize_checkout(ra, 'pi_g1r', 0, 'visa', '4242');
  f2 := public.pay_finalize_checkout(ra, 'pi_g1r', v_cents, 'visa', '4242'); -- a stale caller with the old figure
  assert f ->> 'status' = 'amount_mismatch' and f -> 'job_id' = 'null'::jsonb and f -> 'refund_task_id' = 'null'::jsonb, f::text;
  assert f2 ->> 'status' = 'amount_mismatch' and f2 -> 'job_id' = 'null'::jsonb;
  assert (select status = 'failed' from checkout_sessions where id = ra) and (select count(*) from jobs where booking_request_id = ra) = 0,
    'a payment that was refunded in Stripe must never book';
  assert (select count(*) from payment_tasks where stripe_intent_id = 'pi_g1r') = 0, 'nothing is left to refund, so nothing is queued';

  -- ---- part of it went back: the rest is refunded, nothing is booked ------------------------------
  r := public.pay_prepare_checkout(dan, rb, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '1 day'));
  perform public.pay_attach_checkout_intent(rb, dan, 'pi_g2r', 'cus_dan');
  perform public.pay_mark_checkout_paid(rb, 'pi_g2r', v_cents, 'visa', '4242');
  f := public.pay_finalize_checkout(rb, 'pi_g2r', v_cents - 1000, 'visa', '4242');
  assert f ->> 'status' = 'amount_mismatch' and (select count(*) from jobs where booking_request_id = rb) = 0;
  assert (select count(*) = 1 and bool_and(round(amount * 100) = v_cents - 1000 and status = 'queued')
          from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_g2r'), 'only what Stripe still holds is refunded';

  -- ---- the same, when the only thing that reaches the database is the mark (finalize never arrives) ----
  r := public.pay_prepare_checkout(dan, rc, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '2 days'));
  perform public.pay_attach_checkout_intent(rc, dan, 'pi_g3r', 'cus_dan');
  perform public.pay_mark_checkout_paid(rc, 'pi_g3r', v_cents, 'visa', '4242');
  perform public.pay_mark_checkout_paid(rc, 'pi_g3r', v_cents + 500, 'visa', '4242'); -- never raised
  assert (select paid_amount_cents = v_cents from checkout_sessions where id = rc);
  perform public.pay_mark_checkout_paid(rc, 'pi_g3r', 0, 'visa', '4242');             -- refunded in Stripe since
  assert (select status = 'paid' and paid_amount_cents = 0 from checkout_sessions where id = rc), 'a later, lower amount replaces the stored one';
  update checkout_sessions set paid_at = now() - interval '16 minutes' where id = rc;
  perform private.flush_payments();
  assert (select status = 'failed' and fail_status = 'amount_mismatch' from checkout_sessions where id = rc)
     and (select count(*) from jobs where booking_request_id = rc) = 0 and (select count(*) from payment_tasks where stripe_intent_id = 'pi_g3r') = 0,
    'the sweep must not book a checkout whose payment went back';

  -- ---- paid a day ago and still not booked: refunded by the sweep, never booked, even though it could be ----
  delete from notifications where true;
  r := public.pay_prepare_checkout(dan, rd, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '3 days'));
  perform public.pay_attach_checkout_intent(rd, dan, 'pi_g4r', 'cus_dan');
  perform public.pay_mark_checkout_paid(rd, 'pi_g4r', v_cents, 'visa', '4242');
  update checkout_sessions set paid_at = now() - interval '24 hours 1 minute' where id = rd;
  perform private.flush_payments();
  perform private.flush_payments();
  assert (select status = 'failed' and fail_status = 'quote_changed' and fail_reason = 'Not booked within 24 hours of payment' and refund_task_id is not null
          from checkout_sessions where id = rd);
  assert (select count(*) from jobs where booking_request_id = rd) = 0, 'after 24 hours the sweep refunds, it does not book';
  assert (select count(*) = 1 and bool_and(round(amount * 100) = v_cents and status = 'queued')
          from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_g4r');
  assert (select count(*) = 1 and bool_and(body like '%The app is refunding it now. Do not refund it in Stripe yourself.')
          from notifications where user_id = boss and title = 'A paid checkout was not booked');
  -- The route turning up afterwards gets the same closed answer, and no second refund.
  f := public.pay_finalize_checkout(rd, 'pi_g4r', v_cents, 'visa', '4242');
  assert f ->> 'status' = 'quote_changed' and (select count(*) from payment_tasks where stripe_intent_id = 'pi_g4r') = 1
     and (select count(*) from jobs where booking_request_id = rd) = 0;
  -- Stuck for a day (finalize kept failing), with part already refunded by hand: only the rest goes back.
  r := public.pay_prepare_checkout(dan, re, pg_temp.payload(dan, 'one_time', 'standard', slot + interval '4 days'));
  perform public.pay_attach_checkout_intent(re, dan, 'pi_g5r', 'cus_dan');
  perform public.pay_mark_checkout_paid(re, 'pi_g5r', v_cents, 'visa', '4242');
  perform public.pay_mark_checkout_paid(re, 'pi_g5r', 700, 'visa', '4242');
  update checkout_sessions set paid_at = now() - interval '25 hours', payload = payload || '{"p_sqft": "lots"}' where id = re;
  perform private.flush_payments();
  assert (select status = 'failed' from checkout_sessions where id = re)
     and (select count(*) = 1 and bool_and(amount = 7) from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_g5r');
end $$;

-- ---------------------------------------------------------------------------
-- 17c. A charge that may have reached Stripe is never rewritten and never deleted
-- ---------------------------------------------------------------------------
do $$
declare
  ned uuid := '9b000000-0000-4000-8000-000000000011';
  oda uuid := '9b000000-0000-4000-8000-000000000012';
  pam uuid := '9b000000-0000-4000-8000-000000000013';
  quin uuid := '9b000000-0000-4000-8000-000000000014';
  boss uuid := '9b000000-0000-4000-8000-000000000007';
  u uuid; jn uuid; jo uuid; jp uuid; jq uuid; t payment_tasks%rowtype; c jsonb; o jsonb; v_dep numeric; v_price numeric; tq uuid;
begin
  perform pg_temp.as_nobody();
  foreach u in array array[ned, oda, pam, quin] loop
    perform pg_temp.mk_subscriber(u, 40);
    perform public.pay_set_customer(u, 'cus_' || left(u::text, 8) || right(u::text, 2));
    perform public.pay_set_card(u, 'visa', '4242', true);
  end loop;
  perform public.generate_recurring_visits();
  select id, deposit_amount into jn, v_dep from jobs where customer_id = ned and auto_generated;
  select id into jo from jobs where customer_id = oda and auto_generated;
  select id into jp from jobs where customer_id = pam and auto_generated;
  select id into jq from jobs where customer_id = quin and auto_generated;
  assert jn is not null and jo is not null and jp is not null and jq is not null and v_dep > 25;
  v_price := v_dep - 20;

  -- ---- Ned: outcome unknown, then the price is approved below the deposit, then "Stripe shows it charged" ----
  t := pg_temp.task(jn, 'deposit_visit'); c := pg_temp.claim(jn, 'deposit_visit');
  update payment_tasks set attempt_started_at = now() - interval '24 hours', claimed_at = now() - interval '24 hours' where id = t.id;
  perform private.park_unknown_tasks();
  assert (select status = 'failed' and outcome_unknown and amount = v_dep from payment_tasks where id = t.id)
     and (select deposit_status = 'checking' from jobs where id = jn);
  update jobs set estimated_price = v_price where id = jn;
  perform pg_temp.to_review(jn);
  perform pg_temp.as_user(ned); perform public.review_job(jn, true); perform pg_temp.as_nobody();
  assert (select amount = v_dep and status = 'failed' and outcome_unknown from payment_tasks where id = t.id),
    'the amount Stripe was asked for is never rewritten while the outcome is unknown';
  assert (select amount = v_dep from payments where job_id = jn and kind = 'deposit')
     and (select deposit_status = 'checking' and balance_status = 'paid' from jobs where id = jn);
  perform pg_temp.as_user(boss);
  perform public.owner_resolve_unknown_payment(jn, true, 'pi_ned_dep');
  perform pg_temp.as_nobody();
  assert (select status = 'succeeded' and amount = v_dep and stripe_payment_intent_id = 'pi_ned_dep' from payments where job_id = jn and kind = 'deposit'),
    'what Stripe actually charged is what is recorded';
  assert (select count(*) = 1 and bool_and(amount = 20 and stripe_intent_id = 'pi_ned_dep' and status = 'queued')
          from payment_tasks where job_id = jn and kind = 'refund'), 'and the excess over the price goes back';
  assert (select count(*) = 1 and bool_and(amount = -20 and status = 'pending') from payments where job_id = jn and kind = 'refund');
  assert private.job_owed(jn) = 0 and (select deposit_status = 'paid' from jobs where id = jn);

  -- ---- Oda: the same, but the owner finds no charge: the new attempt asks for the price, not the deposit ----
  t := pg_temp.task(jo, 'deposit_visit'); c := pg_temp.claim(jo, 'deposit_visit');
  update payment_tasks set attempt_started_at = now() - interval '24 hours', claimed_at = now() - interval '24 hours' where id = t.id;
  perform private.park_unknown_tasks();
  update jobs set estimated_price = v_price where id = jo;
  perform pg_temp.to_review(jo);
  perform public.finalize_job(jo);
  assert (select amount = v_dep and outcome_unknown from payment_tasks where id = t.id);
  perform pg_temp.as_user(boss);
  perform public.owner_resolve_unknown_payment(jo, false);
  perform pg_temp.as_nobody();
  c := pg_temp.claim(jo, 'deposit_visit');
  assert (c ->> 'amount_cents')::int = round(v_price * 100) and (c ->> 'attempt')::int = 2 and c ->> 'idempotency_key' = 'task:' || t.id || ':2',
    format('a fresh attempt on a finished clean asks only for what is owed: %s', c);
  assert (select amount = v_price from payments where job_id = jo and kind = 'deposit');
  perform public.pay_complete_payment_task(t.id, true, 'pi_oda_dep', null, false);
  assert private.job_owed(jo) = 0 and (select count(*) from payment_tasks where job_id = jo and kind = 'refund') = 0;
  -- The first attempt had gone through after all: that whole charge goes back.
  perform public.pay_complete_payment_task(t.id, true, 'pi_oda_dep_first', null, false);
  assert (select count(*) = 1 and bool_and(amount = v_price) from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_oda_dep_first');

  -- ---- Pam: with Stripe when the price is approved, then declined: the retry asks for the price ----
  t := pg_temp.task(jp, 'deposit_visit'); c := pg_temp.claim(jp, 'deposit_visit');
  update jobs set estimated_price = v_price where id = jp;
  perform pg_temp.to_review(jp);
  perform public.finalize_job(jp);
  assert (select amount = v_dep and status = 'processing' from payment_tasks where id = t.id);
  perform public.pay_complete_payment_task(t.id, false, null, 'Your card was declined.', true);
  update payment_tasks set next_attempt_at = now() where id = t.id;
  c := pg_temp.claim(jp, 'deposit_visit');
  assert (c ->> 'amount_cents')::int = round(v_price * 100) and (c ->> 'attempt')::int = 2;
  perform public.pay_complete_payment_task(t.id, true, 'pi_pam_dep', null, false);
  assert private.job_owed(jp) = 0 and (select count(*) from payment_tasks where job_id = jp and kind = 'refund') = 0;

  -- ---- Quin: outcome unknown on a visit that has not happened, then the account is deleted ----
  t := pg_temp.task(jq, 'deposit_visit'); c := pg_temp.claim(jq, 'deposit_visit');
  update payment_tasks set attempt_started_at = now() - interval '24 hours', claimed_at = now() - interval '24 hours' where id = t.id;
  perform private.park_unknown_tasks();
  tq := t.id;
  delete from auth.users where id = quin;
  assert (select status = 'failed' and outcome_unknown and job_id is null and customer_id is null and amount = v_dep
                 and last_error = 'Outcome unknown — check Stripe before retrying' from payment_tasks where id = tq),
    'a charge that may have reached Stripe must survive the deletion of its job and account';
  perform pg_temp.as_user(boss);
  o := public.owner_overview();
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 and bool_and((x ->> 'outcome_unknown')::boolean and (x ->> 'can_write_off')::boolean)
          from jsonb_array_elements(o -> 'unpaid_detached') x where (x ->> 'task_id')::uuid = tq);
  -- The webhook says it did charge: recorded and refunded in full, not "Payment task not found".
  perform public.pay_complete_payment_task(tq, true, 'pi_quin_late', null, false);
  assert (select status = 'done' and stripe_intent_id = 'pi_quin_late' and not outcome_unknown from payment_tasks where id = tq);
  assert (select count(*) = 1 and bool_and(amount = v_dep and status = 'queued') from payment_tasks where kind = 'refund' and stripe_intent_id = 'pi_quin_late');
end $$;

-- ---------------------------------------------------------------------------
-- 18. Across everything this suite did: no finished card clean kept more than its price
-- ---------------------------------------------------------------------------
do $$
declare bad text;
begin
  select string_agg(format('%s: kept %s of %s', j.id, k.kept, j.estimated_price), '; ') into bad
  from jobs j
  cross join lateral (
    select (select coalesce(sum(p.amount), 0) from payments p
            where p.job_id = j.id and p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment'))
         + (select coalesce(sum(p.amount), 0) from payments p
            where p.job_id = j.id and p.kind = 'refund' and p.status in ('pending', 'refunded')) as kept) k
  where j.payments_mode = 'stripe' and j.status = 'completed' and k.kept > j.estimated_price
    -- paid offline *and* by a late card charge: the card charge's refund is its own task (checked in part 12)
    and not exists (select 1 from payments p where p.job_id = j.id and p.kind = 'adjustment' and p.status = 'succeeded');
  assert bad is null, 'a finished clean kept more than its price: ' || bad;
  -- The same through the database's own figure, with no exception for parked tasks: every
  -- clean whose charges have all been resolved owes nothing and is owed nothing back.
  select string_agg(format('%s owes %s', j.id, private.job_owed(j.id)), '; ') into bad
  from jobs j
  where j.payments_mode = 'stripe' and j.status = 'completed' and private.job_owed(j.id) < 0
    and not exists (select 1 from payments p where p.job_id = j.id and p.kind = 'adjustment' and p.status = 'succeeded');
  assert bad is null, 'more was kept than the price: ' || bad;
  -- A parked (outcome unknown) or in-flight task always shows the amount of its payment row:
  -- the amount Stripe was asked for.
  assert not exists (select 1 from payment_tasks t join payments p on p.id = t.payment_id
                     where (t.outcome_unknown or t.status = 'processing') and t.kind <> 'refund' and t.amount <> p.amount);
  assert (select count(*) from jobs where payments_mode = 'stripe' and status = 'completed') >= 10, 'the check must have something to check';
  -- And nothing cancelled is still waiting to be charged.
  assert not exists (select 1 from payment_tasks t join jobs j on j.id = t.job_id
                     where j.status = 'cancelled' and t.kind in ('balance', 'deposit_visit') and t.status = 'queued');
end $$;

-- The service role really can run the whole flow with nothing but these functions.
set local role service_role;
do $$
declare
  cara uuid := '9b000000-0000-4000-8000-000000000001';
  j uuid; c jsonb; n int := 0;
begin
  perform pg_temp.as_nobody();
  j := pg_temp.checkout(cara, 'one_time', 'standard', date_trunc('hour', now()) + interval '20 days', 'pi_role');
  assert j is not null;
  assert (public.pay_payment_by_intent('pi_role')) ->> 'status' = 'booked';
  perform pg_temp.to_review(j);
  perform pg_temp.as_user(cara);
  perform public.review_job(j, true);
  perform pg_temp.as_nobody();
  for c in select * from public.pay_claim_payment_tasks(20) loop
    n := n + 1;
    perform public.pay_complete_payment_task((c ->> 'task_id')::uuid, true, 'ref_' || (c ->> 'task_id'), null, false);
  end loop;
  assert n > 0, 'the service role drains tasks';
  assert (select count(*) from public.pay_claim_payment_tasks(20)) = 0;
  perform public.pay_set_card(cara, 'visa', '4242', false);
  assert public.pay_record_stripe_event('evt_role', 'x');
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- 19. Going from test keys to live keys with test payments on record
-- ---------------------------------------------------------------------------
do $$
declare res jsonb; n_booked int; n_jobs int; n_pay int;
begin
  perform pg_temp.as_nobody();
  select count(*) into n_booked from checkout_sessions where status = 'booked';
  select count(*) into n_jobs from jobs;
  select count(*) into n_pay from payments;
  assert (select count(*) from private.stripe_customers) > 3 and (select count(*) from payment_tasks where status in ('queued', 'processing', 'failed')) > 0
     and (select count(*) from checkout_sessions where status <> 'booked') > 0;
  -- Refused while card payments are on record …
  begin
    perform private.clear_stripe_state();
    raise exception 'cleared without confirmation';
  exception when others then
    assert sqlerrm like 'There are % card payment(s), % waiting payment task(s) and % paid checkout(s) not yet booked on record.%', sqlerrm;
  end;
  begin
    perform private.clear_stripe_state('yes');
    raise exception 'cleared with the wrong confirmation';
  exception when others then
    assert sqlerrm like 'There are %', sqlerrm;
  end;
  assert (select count(*) from private.stripe_customers) > 3, 'a refused clear changes nothing';
  -- … unless they are declared test data.
  res := private.clear_stripe_state('CLEAR TEST DATA');
  assert (res ->> 'stripe_customers')::int > 3 and (res ->> 'tasks_cancelled')::int > 0, res::text;
  assert (select count(*) from private.stripe_customers) = 0
     and (select count(*) from profiles where card_brand is not null or card_last4 is not null or card_consent_at is not null) = 0,
    'no test-mode customer or card survives';
  assert (select count(*) from checkout_sessions where status <> 'booked') = 0 and (select count(*) from checkout_sessions) = n_booked,
    'open checkouts are forgotten; bookings keep their record';
  assert (select count(*) from payment_tasks where status in ('queued', 'processing', 'failed')) = 0
     and (select count(*) from public.pay_claim_payment_tasks(20)) = 0, 'nothing test-mode is ever sent to the live keys';
  assert (select count(*) from payments where status = 'pending') = 0
     and (select count(*) from jobs where balance_status in ('due', 'failed', 'checking') or deposit_status in ('due', 'failed', 'checking')) = 0;
  assert (select count(*) from jobs) = n_jobs and (select count(*) from payments) = n_pay, 'no job or payment row is deleted';
  -- Recurring visits wait for a card again.
  assert public.generate_recurring_visits() = 0;
end $$;

rollback;
