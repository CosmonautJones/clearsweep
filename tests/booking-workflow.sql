-- Run against a migrated disposable Supabase database with psql -v ON_ERROR_STOP=1.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;

-- An unrelated customer's records and hub reference must survive a demo reset.
insert into auth.users (id, email) values ('88888888-8888-4888-8888-888888888888', 'test@example.invalid');
insert into jobs (customer_id, address, booking_type, service_tier, scheduled_window, hub_id)
values ('88888888-8888-4888-8888-888888888888', 'Test location', 'one_time', 'standard', now(),
        'bbbbbbbb-0000-4000-8000-000000000001');

set local role authenticated;
do $$
declare
  alex uuid := '11111111-1111-4111-8111-111111111111';
  crew uuid := '22222222-2222-4222-8222-222222222222';
  owner_id uuid := '66666666-6666-4666-8666-666666666666';
  sam uuid := '77777777-7777-4777-8777-777777777777';
  other_id uuid := '88888888-8888-4888-8888-888888888888';
  token uuid := gen_random_uuid();
  slot timestamptz := now() + interval '6 days';
  room jsonb := '[{"room_name":"Kitchen","room_type":"kitchen","customer_photo_url":"/demo/rooms/kitchen-dirty.svg"}]';
  quote jsonb; result jsonb; job uuid; again uuid; rid uuid; before_count int; cutoff int;
begin
  perform pg_temp.as_user(sam);
  perform public.reset_demo();
  perform pg_temp.as_user(other_id);
  assert exists(select 1 from jobs where customer_id = other_id and hub_id is not null), 'reset touched another customer';
  begin
    perform public.reset_demo();
    raise exception 'Expected reset to require a demo account';
  exception when raise_exception then
    if sqlerrm <> 'Demo account required' then raise; end if;
  end;

  perform pg_temp.as_user(sam);
  quote := quote_job('baseline_deep','deep',1200,2,1,'{}','moderate',42.25,-83.6,slot,'plus');
  cutoff := (quote->>'cancel_free_hours')::int;
  select count(*) into before_count from jobs where customer_id = sam;
  begin
    perform confirm_clean(token,-1,0,cutoff,'baseline_deep','deep','Test location',42.25,-83.6,1200,2,1,
      '{}','moderate',slot,slot+interval '3 hours',null,room,'plus');
    raise exception 'Expected price change';
  exception when sqlstate 'CS001' then null; end;
  assert (select count(*) from jobs where customer_id = sam) = before_count, 'price mismatch created a job';

  job := confirm_clean(token,(quote->>'total')::numeric,(quote->>'deposit')::numeric,cutoff,'baseline_deep','deep',
    'Test location',42.25,-83.6,1200,2,1,'{}','moderate',slot,slot+interval '3 hours',null,room,'plus');
  again := confirm_clean(token,(quote->>'total')::numeric,(quote->>'deposit')::numeric,cutoff,'baseline_deep','deep',
    'Test location',42.25,-83.6,1200,2,1,'{}','moderate',slot,slot+interval '3 hours',null,room,'plus');
  assert job = again and (select count(*) from payments where job_id = job) = 1, 'retry duplicated checkout';

  begin
    perform confirm_clean(token,(quote->>'total')::numeric,(quote->>'deposit')::numeric,cutoff,'baseline_deep','deep',
      'Changed address',42.25,-83.6,1200,2,1,'{}','moderate',slot,slot+interval '3 hours',null,room,'plus');
    raise exception 'Expected an edited retry to report the original booking';
  exception when sqlstate 'CS004' then null; end;
  assert not has_function_privilege('authenticated','public.update_rate_card(jsonb)','execute'),
    'old clients can overwrite a versioned rate card';
  perform pg_temp.as_user(crew);
  perform accept_job(job);
  perform start_job(job);
  select id into strict rid from job_rooms where job_id = job;
  perform crew_update_room(rid, '/demo/rooms/kitchen-dirty.svg', '/demo/rooms/kitchen-clean.svg', true);
  perform submit_job(job);
  perform pg_temp.as_user(sam);
  perform review_job(job,false,jsonb_build_array(jsonb_build_object('room_id',rid,'note','Check the sink')));
  assert (select crew_after_photo_url is null from job_rooms where id = rid), 'touch-up retained old evidence';
  perform pg_temp.as_user(crew);
  perform crew_update_room(rid, null, '/demo/rooms/kitchen-clean.svg?retake', true);
  perform submit_job(job);
  perform pg_temp.as_user(sam);
  perform review_job(job,true);
  assert (select subscription_plan = 'plus' and baseline_job_id = job from profiles where id = sam), 'baseline failed';
  assert (select sum(amount) from payments where job_id = job) = (quote->>'total')::numeric, 'receipt differs from quote';

  perform pg_temp.as_user(alex);
  slot := now() + make_interval(hours => cutoff+1);
  quote := quote_job('one_time','standard',1200,2,1,'{}','moderate',42.25,-83.6,slot);
  job := confirm_clean(gen_random_uuid(),(quote->>'total')::numeric,(quote->>'deposit')::numeric,cutoff,
    'one_time','standard','Test location',42.25,-83.6,1200,2,1,'{}','moderate',slot,slot+interval '3 hours',null,room);
  perform pg_temp.as_user(owner_id);
  perform save_rate_card(jsonb_build_object('cancel_free_hours',cutoff+5),(select updated_at from rate_card where id=1));
  begin
    perform save_rate_card(jsonb_build_object('cancel_free_hours',0),now()-interval '1 day');
    raise exception 'Expected stale owner edit to fail';
  exception when sqlstate 'CS003' then null; end;
  perform pg_temp.as_user(alex);
  begin
    perform confirm_cancellation(job,null,false);
    raise exception 'Expected changed refund consent';
  exception when sqlstate 'CS002' then null; end;
  assert (select status = 'open' from jobs where id = job), 'mismatched terms cancelled the job';
  result := confirm_cancellation(job,null,true);
  assert (result->>'refunded')::boolean and (result->>'cancel_free_hours')::int = cutoff, 'lost original terms';
  assert (select sum(amount) from payments where job_id = job) = 0, 'refund did not offset deposit';
end $$;
reset role;
do $$
declare
  active_id uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
begin
  update jobs set status = 'pending_review', auto_approve_at = now() - interval '1 second' where id = active_id;
  perform auto_approve_due();
  perform auto_approve_due();
  assert (select status = 'completed' from jobs where id = active_id), 'expired review was not approved';
  assert (select count(*) from payments where job_id = active_id and kind = 'balance') = 1,
    'scheduled approval must record the balance exactly once';
end $$;
rollback;
