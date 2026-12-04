-- 0.8.0 (migration 20261204000022): tips, ratings, text messages, late-cancellation fees.
-- Run against a migrated, disposable *demo* database with psql -v ON_ERROR_STOP=1. Rolls back.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.as_nobody() returns void language sql as $$
  select set_config('request.jwt.claims', '', true);
$$;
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
create function pg_temp.notified(p_user uuid, p_kind text, p_job uuid) returns bigint language sql as $$
  select count(*) from public.notifications where user_id = p_user and kind = p_kind and job_id is not distinct from p_job;
$$;
-- One payment task through the runner's two calls, with the given outcome.
create function pg_temp.run_task(p_task uuid, p_ok boolean, p_ref text, p_retryable boolean default true) returns void
language plpgsql as $$
begin
  update public.payment_tasks set next_attempt_at = now() where id = p_task and status = 'queued';
  perform public.pay_claim_payment_tasks(50);
  assert (select status = 'processing' from public.payment_tasks where id = p_task), 'the task was claimed';
  perform public.pay_complete_payment_task(p_task, p_ok, p_ref, case when p_ok then null else 'Your card was declined.' end, p_retryable);
end $$;

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('c8000000-0000-4000-8000-000000000001', 'cust08@example.invalid', now(), '{"full_name":"Cora Customer"}'),
  ('c8000000-0000-4000-8000-000000000002', 'crew08@example.invalid', now(), '{"full_name":"Remy Cleaner"}'),
  ('c8000000-0000-4000-8000-000000000003', 'boss08@example.invalid', now(), '{"full_name":"Olive Owner"}'),
  ('c8000000-0000-4000-8000-000000000004', 'other08@example.invalid', now(), '{"full_name":"Otto Other"}');
update profiles set role = 'crew', crew_active = true where id = 'c8000000-0000-4000-8000-000000000002';
update profiles set role = 'owner' where id = 'c8000000-0000-4000-8000-000000000003';

-- ---------------------------------------------------------------------------
-- 1. Terms are copied onto new jobs only
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c8000000-0000-4000-8000-000000000001';
  j uuid; jv uuid;
begin
  assert (select late_cancel_fee = 40 and review_link is null from rate_card where id = 1), 'defaults';
  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount)
  values (cora, 'one_time', 'standard', now() + interval '3 days', '1 Main St', 200, 100) returning id into j;
  assert (select late_cancel_fee = 40 from jobs where id = j), 'a new booking carries the fee';
  -- A plan visit of a customer who has only booked under these terms gets it too...
  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, address, estimated_price, auto_generated)
  values (cora, 'subscription_maintenance', 'standard', now() + interval '9 days', '1 Main St', 120, true) returning id into jv;
  assert (select late_cancel_fee = 40 from jobs where id = jv), 'plan visit under the new terms';
  -- ...but not one of a customer who never has.
  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, address, estimated_price, auto_generated)
  values ('c8000000-0000-4000-8000-000000000004', 'subscription_maintenance', 'standard', now() + interval '9 days', '2 Main St', 120, true)
  returning id into jv;
  assert (select late_cancel_fee is null from jobs where id = jv), 'no fee on a plan visit of a customer who never saw the terms';
  delete from jobs where customer_id in (cora, 'c8000000-0000-4000-8000-000000000004');

  -- The quote shows the fee; the owner edits it and the review link.
  perform pg_temp.as_user(cora);
  assert (public.quote_job('one_time', 'standard', 1200, 2, 1, '{}', 'moderate', 42.25, -83.6, null, null) ->> 'late_cancel_fee')::numeric = 40;
  perform pg_temp.fails('select public.update_rate_card(''{"late_cancel_fee": 10}'')', 'Owners only');
  perform pg_temp.as_user('c8000000-0000-4000-8000-000000000003');
  perform public.save_rate_card('{"late_cancel_fee": 35, "review_link": "https://g.page/r/example/review"}', (select updated_at from rate_card where id = 1));
  assert (select late_cancel_fee = 35 and review_link = 'https://g.page/r/example/review' from rate_card where id = 1);
  perform pg_temp.fails('select public.update_rate_card(''{"late_cancel_fee": 900}'')', 'Rate card: late_cancel_fee must be between 0 and 500');
  perform pg_temp.fails('select public.update_rate_card(''{"review_link": "http://insecure.example"}'')',
    'Rate card: the review link must start with https:// and be under 300 characters');
  perform public.update_rate_card('{"deep_base": 450}');
  assert (select review_link is not null from rate_card where id = 1), 'a missing key leaves the link';
  perform public.update_rate_card('{"late_cancel_fee": 40, "review_link": ""}');
  assert (select late_cancel_fee = 40 and review_link is null from rate_card where id = 1), 'an empty link clears it';
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 2. Tips
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c8000000-0000-4000-8000-000000000001';
  remy uuid := 'c8000000-0000-4000-8000-000000000002';
  otto uuid := 'c8000000-0000-4000-8000-000000000004';
  j uuid; js uuid; t uuid; res jsonb;
begin
  insert into jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, address, estimated_price,
                    completed_at, payments_mode)
  values (cora, remy, 'completed', 'one_time', 'standard', now() - interval '1 day', '1 Main St', 180, now() - interval '1 day', 'simulated')
  returning id into j;

  perform pg_temp.as_user(otto);
  perform pg_temp.fails(format('select public.tip_job(%L, 10)', j), 'Not your job');
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.tip_job(%L, 0.5)', j), 'A tip must be between $1 and $180.00');
  perform pg_temp.fails(format('select public.tip_job(%L, 181)', j), 'A tip must be between $1 and $180.00');
  res := public.tip_job(j, 27);
  assert res ->> 'status' = 'paid' and (res ->> 'amount')::numeric = 27 and res ->> 'crew_name' = 'Remy', format('simulated tip: %s', res);
  assert (select tip_amount = 27 from jobs where id = j), 'the tip is on the job';
  assert (select count(*) = 1 from payments where job_id = j and kind = 'tip' and amount = 27 and status = 'succeeded');
  assert pg_temp.notified(remy, 'tip_received', j) = 1, 'the cleaner hears about it';
  perform pg_temp.fails(format('select public.tip_job(%L, 5)', j), 'You already tipped for this clean. Thank you!');

  -- Not before approval, not after 14 days.
  perform pg_temp.as_nobody();
  update jobs set status = 'pending_review' where id = j;
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.tip_job(%L, 5)', j), 'You can tip once the clean is approved');
  perform pg_temp.as_nobody();
  update jobs set status = 'completed', completed_at = now() - interval '15 days' where id = j;
  delete from payments where job_id = j and kind = 'tip';
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.tip_job(%L, 5)', j), 'Tips can be added for 14 days after a clean');
  perform pg_temp.as_nobody();

  -- Stripe: the card on file, through the payment runner.
  insert into jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, address, estimated_price,
                    completed_at, payments_mode, balance_status)
  values (cora, remy, 'completed', 'one_time', 'standard', now() - interval '1 day', '1 Main St', 300, now(), 'stripe', 'paid')
  returning id into js;
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.tip_job(%L, 30)', js), 'Add a card under your account to leave a tip');
  perform pg_temp.as_nobody();
  insert into private.stripe_customers (user_id, customer_id) values (cora, 'cus_v08');
  update profiles set card_brand = 'visa', card_last4 = '4242', card_consent_at = now() where id = cora;
  perform pg_temp.as_user(cora);
  res := public.tip_job(js, 30);
  assert res ->> 'status' = 'pending', 'a card tip waits for the charge';
  perform pg_temp.as_nobody();
  select id into t from payment_tasks where job_id = js and kind = 'tip';
  assert (select status = 'pending' and method_label = 'Visa •••• 4242' from payments where job_id = js and kind = 'tip'),
    format('pending tip row: %s', (select method_label from payments where job_id = js and kind = 'tip'));
  -- A decline is retried; the customer is only told when it is final.
  perform pg_temp.run_task(t, false, null);
  assert (select status = 'queued' and schedule_step = 1 from payment_tasks where id = t);
  assert pg_temp.notified(cora, 'payment_failed', js) = 0;
  perform pg_temp.run_task(t, true, 'pi_tip_1');
  assert (select status = 'done' from payment_tasks where id = t);
  assert (select status = 'succeeded' and stripe_payment_intent_id = 'pi_tip_1' from payments where job_id = js and kind = 'tip');
  assert (select tip_amount = 30 and balance_status = 'paid' from jobs where id = js), 'tip recorded, balance untouched';
  assert pg_temp.notified(remy, 'tip_received', js) = 1 and pg_temp.notified(cora, 'payment_succeeded', js) = 1;
  assert not exists (select 1 from payment_tasks where job_id = js and kind = 'refund'), 'a tip on a finished clean is never refunded as excess';

  -- Privileges: nobody writes the new job columns directly.
  set local role authenticated;
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('update public.jobs set tip_amount = 999 where id = %L', js), 'permission denied for table jobs');
  reset role;
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 3. Ratings
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c8000000-0000-4000-8000-000000000001';
  remy uuid := 'c8000000-0000-4000-8000-000000000002';
  olive uuid := 'c8000000-0000-4000-8000-000000000003';
  otto uuid := 'c8000000-0000-4000-8000-000000000004';
  j uuid; res jsonb; n bigint;
begin
  select id into j from jobs where customer_id = cora and payments_mode = 'stripe' and status = 'completed';
  perform pg_temp.as_user(otto);
  perform pg_temp.fails(format('select public.rate_job(%L, 5, null)', j), 'Not your job');
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.rate_job(%L, 6, null)', j), 'Choose 1 to 5 stars');
  res := public.rate_job(j, 5, '  Spotless kitchen  ');
  assert (res ->> 'rating')::int = 5 and res -> 'review_link' = 'null'::jsonb, format('rated: %s', res);
  assert (select rating = 5 and comment = 'Spotless kitchen' and crew_id = remy from job_reviews where job_id = j);
  assert pg_temp.notified(remy, 'rating_received', j) = 1 and pg_temp.notified(olive, 'low_rating', j) = 0;
  -- Re-rated lower: the owner hears about it, with the comment.
  perform pg_temp.as_nobody();
  update rate_card set review_link = 'https://g.page/r/example/review' where id = 1;
  perform pg_temp.as_user(cora);
  res := public.rate_job(j, 2, 'Missed the bathroom');
  assert res ->> 'review_link' = 'https://g.page/r/example/review', 'the review link is offered whatever the rating';
  assert (select count(*) = 1 and min(rating) = 2 from job_reviews where job_id = j), 'one rating per clean, updated';
  assert (select body like '%Missed the bathroom%' from notifications where user_id = olive and kind = 'low_rating' and job_id = j);

  -- The cleaner sees stars, never comments; another customer sees nothing.
  set local role authenticated;
  perform pg_temp.as_user(remy);
  select count(*) into n from public.job_reviews;
  assert n = 0, 'a cleaner cannot read the reviews table';
  res := public.crew_rating_summary(null);
  assert (res ->> 'average')::numeric = 2 and (res ->> 'count')::int = 1 and res::text not like '%bathroom%', format('summary: %s', res);
  perform pg_temp.fails(format('select public.crew_rating_summary(%L)', otto), 'Owners only');
  perform pg_temp.as_user(otto);
  select count(*) into n from public.job_reviews;
  assert n = 0;
  perform pg_temp.fails(format('insert into public.job_reviews (job_id, customer_id, rating) values (%L, %L, 5)', j, otto),
    'permission denied for table job_reviews');
  perform pg_temp.as_user(cora);
  select count(*) into n from public.job_reviews;
  assert n = 1, 'the customer reads their own rating';
  perform pg_temp.as_user(olive);
  assert (public.owner_overview() -> 'ratings' ->> 'count')::int >= 1
     and jsonb_array_length(public.owner_overview() -> 'ratings' -> 'low') >= 1, 'the owner sees ratings';
  assert (public.owner_overview() ->> 'tips_30d')::numeric >= 30;
  reset role;

  -- Locked after 14 days.
  perform pg_temp.as_nobody();
  update job_reviews set created_at = now() - interval '15 days' where job_id = j;
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.rate_job(%L, 4, null)', j), 'This rating can no longer be changed');
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 4. Text messages and "on my way"
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c8000000-0000-4000-8000-000000000001';
  remy uuid := 'c8000000-0000-4000-8000-000000000002';
  otto uuid := 'c8000000-0000-4000-8000-000000000004';
  j uuid; res jsonb;
begin
  perform pg_temp.as_user(cora);
  perform pg_temp.fails('select public.set_sms_alerts(''555-0100'', true)', 'Enter a 10-digit US mobile number');
  perform pg_temp.fails('select public.set_sms_alerts(''(123) 555-0188'', true)', 'Enter a 10-digit US mobile number');
  res := public.set_sms_alerts('(734) 555-0188', true);
  assert res ->> 'phone' = '+17345550188';
  assert (select sms_phone = '+17345550188' and sms_consent_at is not null and sms_opted_out_at is null from profiles where id = cora);
  perform public.set_sms_alerts(null, false);
  assert (select sms_phone = '+17345550188' and sms_consent_at is null from profiles where id = cora), 'off keeps the number, drops consent';
  perform public.set_sms_alerts('+1 734 555 0188', true);
  -- Not a column anyone may write directly.
  set local role authenticated;
  perform pg_temp.fails(format('update public.profiles set sms_consent_at = now() where id = %L', cora), 'permission denied for table profiles');
  reset role;
  perform pg_temp.as_nobody();

  -- Only the two kinds worth a text get the sms channel.
  perform public.notify(cora, 'visit_reminder', 't', 'b', null);
  perform public.notify(cora, 'job_booked', 't', 'b', null);
  assert (select channels = '{inapp,push,email,sms}' from notifications where user_id = cora and kind = 'visit_reminder');
  assert (select channels = '{inapp,push,email}' from notifications where user_id = cora and kind = 'job_booked');

  insert into jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, address, estimated_price)
  values (cora, remy, 'accepted', 'one_time', 'standard', now() + interval '5 hours', '1 Main St', 150) returning id into j;
  perform pg_temp.as_user(otto);
  perform pg_temp.fails(format('select public.crew_on_the_way(%L, 20)', j), 'Not your job');
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.crew_on_the_way(%L, 20)', j), 'You can send this from 3 hours before the arrival window');
  perform pg_temp.as_nobody();
  update jobs set scheduled_window = now() + interval '30 minutes' where id = j;
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.crew_on_the_way(%L, 500)', j), 'Arrival time must be between 1 and 180 minutes');
  res := public.crew_on_the_way(j, 20);
  assert (select on_the_way_at is not null and eta_at between now() + interval '19 minutes' and now() + interval '21 minutes' from jobs where id = j);
  assert (select count(*) = 1 and bool_and(channels @> '{sms}') and bool_and(body = 'Remy is heading to you now and should arrive in about 20 minutes.')
          from notifications where user_id = cora and kind = 'on_the_way' and job_id = j), 'the customer is told, by text too';
  perform public.crew_on_the_way(j, null);
  assert (select count(*) = 1 and bool_and(body = 'Remy is heading to you now.') from notifications where user_id = cora and kind = 'on_the_way'),
    'sent again within 10 minutes: the same notification, updated';
  perform pg_temp.as_nobody();
  update jobs set status = 'in_progress' where id = j;
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.crew_on_the_way(%L, 5)', j), 'You can only send this before the clean starts');
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 5. Late-cancellation fee
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c8000000-0000-4000-8000-000000000001';
  remy uuid := 'c8000000-0000-4000-8000-000000000002';
  olive uuid := 'c8000000-0000-4000-8000-000000000003';
  otto uuid := 'c8000000-0000-4000-8000-000000000004';
  j uuid; t uuid; res jsonb;
begin
  -- (a) Simulated, late, deposit $25 < fee $40: the $15 shortfall is charged.
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, 'open', 'one_time', 'standard', now() + interval '10 hours', '1 Main St', 50, 25, 'simulated') returning id into j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, 'Sick', false);
  assert (res ->> 'late_fee')::numeric = 15 and not (res ->> 'refunded')::boolean, format('late simulated: %s', res);
  assert (select count(*) = 1 from payments where job_id = j and kind = 'forfeit' and amount = 25);
  assert (select count(*) = 1 from payments where job_id = j and kind = 'cancel_fee' and amount = 15 and status = 'succeeded');

  -- (b) Deposit already above the fee: nothing more.
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, 'open', 'one_time', 'standard', now() + interval '10 hours', '1 Main St', 200, 100, 'simulated') returning id into j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, null, false);
  assert (res ->> 'late_fee')::numeric = 0 and not exists (select 1 from payments where job_id = j and kind = 'cancel_fee');

  -- (c) Early: refunded, no fee.
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, 'open', 'one_time', 'standard', now() + interval '5 days', '1 Main St', 200, 100, 'simulated') returning id into j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, null, true);
  assert (res ->> 'refunded')::boolean and (res ->> 'late_fee')::numeric = 0;

  -- (d) A credit clean with no deposit: the fee alone, and the expected-refund check applies.
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, 'open', 'credit_deep', 'deep', now() + interval '10 hours', '1 Main St', 0, 0, 'simulated') returning id into j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, null, false);
  assert (res ->> 'late_fee')::numeric = 0, 'never more than the clean''s price (a $0 clean costs nothing)';
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, 'open', 'one_time', 'standard', now() + interval '10 hours', '1 Main St', 120, 0, 'simulated') returning id into j;
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.confirm_cancellation(%L, null, true)', j),
    'The cancellation deadline changed the refund. Review the amount and confirm again.', 'CS002');
  assert (select status = 'open' from jobs where id = j), 'nothing happened';
  res := public.confirm_cancellation(j, null, false);
  assert (res ->> 'late_fee')::numeric = 40;

  -- (e) Booked before the fee existed: no fee, as before.
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode, late_cancel_fee)
  values (cora, 'open', 'one_time', 'standard', now() + interval '10 hours', '1 Main St', 120, 0, 'simulated', 0) returning id into j;
  update jobs set late_cancel_fee = null where id = j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, null, false);
  assert (res ->> 'late_fee')::numeric = 0 and not exists (select 1 from payments where job_id = j and kind = 'cancel_fee');

  -- (f) Stripe, card agreed under the new terms: charged off-session, never refunded for being cancelled.
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount,
                    payments_mode, deposit_status)
  values (cora, 'open', 'subscription_maintenance', 'standard', now() + interval '10 hours', '1 Main St', 120, 60, 'stripe', 'due')
  returning id into j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, null, false);
  assert (res ->> 'late_fee')::numeric = 40, format('uncollected plan deposit: the whole fee: %s', res);
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 from payments where job_id = j and kind = 'forfeit' and status = 'cancelled'), 'deposit still listed as not collected';
  select id into t from payment_tasks where job_id = j and kind = 'cancel_fee';
  assert (select status = 'queued' and amount = 40 from payment_tasks where id = t), 'the fee task survives the cancellation';
  perform pg_temp.run_task(t, false, null, false);
  assert (select status = 'failed' from payment_tasks where id = t);
  assert pg_temp.notified(olive, 'payment_failed', j) = 1 and pg_temp.notified(cora, 'payment_failed', j) = 1;
  perform pg_temp.as_user(olive);
  assert exists (select 1 from jsonb_array_elements(public.owner_overview() -> 'cancel_fees') e
                 where (e ->> 'job_id')::uuid = j and e ->> 'status' = 'failed'), 'on the owner''s list';
  perform public.owner_retry_cancel_fee(j);
  perform pg_temp.as_nobody();
  perform pg_temp.run_task(t, true, 'pi_fee_1');
  assert (select status = 'succeeded' from payments where job_id = j and kind = 'cancel_fee');
  assert not exists (select 1 from payment_tasks where job_id = j and kind = 'refund'), 'a fee on a cancelled clean is kept';
  assert (select status = 'cancelled' from jobs where id = j);
  perform pg_temp.as_user(olive);
  perform pg_temp.fails(format('select public.owner_waive_cancel_fee(%L)', j), 'No fee to waive on this clean');
  perform pg_temp.as_nobody();

  -- (g) Card agreed before the new terms: not collected, listed for the owner, and waivable.
  update profiles set card_consent_at = (select fee_terms_since from private.terms) - interval '1 day' where id = cora;
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount,
                    payments_mode, deposit_status)
  values (cora, 'open', 'one_time', 'standard', now() + interval '10 hours', '1 Main St', 120, 0, 'stripe', 'paid')
  returning id into j;
  perform pg_temp.as_user(cora);
  res := public.confirm_cancellation(j, null, false);
  assert (res ->> 'late_fee')::numeric = 0;
  perform pg_temp.as_nobody();
  assert (select count(*) = 1 from payments where job_id = j and kind = 'cancel_fee' and status = 'cancelled' and method_label = 'Not collected');
  assert not exists (select 1 from payment_tasks where job_id = j and kind = 'cancel_fee');
  perform pg_temp.as_user(olive);
  assert exists (select 1 from jsonb_array_elements(public.owner_overview() -> 'cancel_fees') e
                 where (e ->> 'job_id')::uuid = j and e ->> 'status' = 'not_collected');
  perform public.owner_waive_cancel_fee(j);
  assert (select method_label = 'Waived' from payments where job_id = j and kind = 'cancel_fee');
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.owner_waive_cancel_fee(%L)', j), 'Owners only');
  perform pg_temp.as_nobody();

  -- (h) A customer no-show costs the fee; a crew no-show does not.
  update profiles set card_consent_at = now() where id = cora;
  insert into jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, remy, 'accepted', 'one_time', 'standard', now() - interval '1 hour', '1 Main St', 100, 10, 'simulated') returning id into j;
  perform pg_temp.as_user(olive);
  perform public.report_no_show(j, 'customer');
  assert (select status = 'cancelled' from jobs where id = j);
  assert (select count(*) = 1 from payments where job_id = j and kind = 'cancel_fee' and amount = 30), 'fee less the kept $10 deposit';
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount, payments_mode)
  values (cora, remy, 'accepted', 'one_time', 'standard', now() - interval '1 hour', '1 Main St', 100, 10, 'simulated') returning id into j;
  perform pg_temp.as_user(olive);
  perform public.report_no_show(j, 'crew');
  assert not exists (select 1 from payments where job_id = j and kind = 'cancel_fee');

  -- (i) A queued fee goes with a deleted job; nothing is left to charge.
  perform pg_temp.as_nobody();
  insert into jobs (customer_id, status, booking_type, service_tier, scheduled_window, address, estimated_price, deposit_amount,
                    payments_mode, deposit_status)
  values (cora, 'open', 'one_time', 'standard', now() + interval '10 hours', '1 Main St', 120, 0, 'stripe', 'paid')
  returning id into j;
  perform pg_temp.as_user(cora);
  perform public.confirm_cancellation(j, null, false);
  perform pg_temp.as_nobody();
  assert exists (select 1 from payment_tasks where job_id = j and kind = 'cancel_fee' and status = 'queued');
  delete from jobs where id = j;
  assert not exists (select 1 from payment_tasks where kind = 'cancel_fee' and job_id is null and status = 'queued'),
    'no detached fee left to charge';
end $$;

-- ---------------------------------------------------------------------------
-- 6. Privileges of the new functions
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['public.tip_job(uuid,numeric)', 'public.rate_job(uuid,integer,text)', 'public.crew_rating_summary(uuid)',
                           'public.set_sms_alerts(text,boolean)', 'public.crew_on_the_way(uuid,integer)',
                           'public.owner_waive_cancel_fee(uuid)', 'public.owner_retry_cancel_fee(uuid)'] loop
    assert has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute'), f;
  end loop;
  foreach f in array array['private.charge_cancel_fee(uuid)', 'private.apply_task_result(uuid,boolean,text,text,boolean)',
                           'private.apply_task_result_v07(uuid,boolean,text,text,boolean)', 'private.release_job_money(uuid)',
                           'public.owner_overview_v07()', 'public.jobs_set_cancel_terms()', 'public.notifications_add_sms()',
                           'public.cancel_job(uuid,text)'] loop
    assert not has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute'), f;
  end loop;
  assert not has_table_privilege('authenticated', 'private.terms', 'select');
end $$;

rollback;
