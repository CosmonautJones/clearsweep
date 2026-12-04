-- 0.8.1 (migration 20261204000023): the findings of the six-month simulation.
-- Run against a migrated, disposable *demo* database with psql -v ON_ERROR_STOP=1. Rolls back.
-- The two-session race on the overlap rule is in tests/sim-findings-race.sh (it needs commits).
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
-- The DETAIL of the error p_sql must raise with this state.
create function pg_temp.detail_of(p_sql text, p_state text) returns text
language plpgsql as $$
declare v_detail text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    if sqlstate <> p_state then raise exception 'expected % from [%] but got % "%"', p_state, p_sql, sqlstate, sqlerrm; end if;
    return coalesce(v_detail, '');
  end;
  raise exception 'expected % from [%] but it succeeded', p_state, p_sql;
end $$;
-- A job written straight into the table (fixtures only).
create function pg_temp.mkjob(
  p_customer uuid, p_crew uuid, p_status text, p_window timestamptz, p_end timestamptz,
  p_price numeric default 200, p_payout numeric default 150, p_address text default '1 Main St, Ypsilanti'
) returns uuid language sql as $$
  insert into public.jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, estimated_price, clean_subtotal, crew_payout, deposit_amount, accepted_at, quote)
  values (p_customer, p_crew, p_status, 'one_time', 'standard', p_window, p_end, p_address, p_price, p_price, p_payout,
    round(p_price / 2, 2), case when p_crew is not null then now() end,
    jsonb_build_object('clean_subtotal', p_price, 'rush_fee', 0, 'travel_fee_cleaner', 0, 'crew_payout', p_payout,
                       'cancel_free_hours', 48, 'lines', '[]'::jsonb))
  returning id;
$$;
-- Walks a paged function to the end and returns every id in the order received. p_call is the
-- call up to and including its last own argument and a comma, e.g. 'public.owner_jobs_page(p_status => ''open'','.
create function pg_temp.walk(p_call text, p_limit integer) returns uuid[]
language plpgsql as $$
declare v_ids uuid[] := '{}'; v_before timestamptz; v_id uuid; r jsonb; n integer := 0;
begin
  loop
    execute format('select %s p_before => %L, p_before_id => %L, p_limit => %s)', p_call, v_before, v_id, p_limit) into r;
    assert jsonb_array_length(r -> 'rows') <= p_limit, 'a page is never longer than its limit';
    v_ids := v_ids || array(select (x ->> 'id')::uuid from jsonb_array_elements(r -> 'rows') with ordinality t(x, o) order by o);
    if not (r ->> 'has_more')::boolean then
      assert r -> 'next_before' = 'null'::jsonb and r -> 'next_before_id' = 'null'::jsonb, 'the last page has no cursor';
      return v_ids;
    end if;
    assert jsonb_array_length(r -> 'rows') = p_limit, 'a page that has more is full';
    v_before := (r ->> 'next_before')::timestamptz; v_id := (r ->> 'next_before_id')::uuid;
    n := n + 1; assert n < 500, 'paging does not end';
  end loop;
end $$;

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('c9000000-0000-4000-8000-000000000001', 'cust81@example.invalid', now(), '{"full_name":"Cora Customer"}'),
  ('c9000000-0000-4000-8000-000000000002', 'crew81@example.invalid', now(), '{"full_name":"Remy Cleaner"}'),
  ('c9000000-0000-4000-8000-000000000003', 'boss81@example.invalid', now(), '{"full_name":"Olive Owner"}'),
  ('c9000000-0000-4000-8000-000000000004', 'other81@example.invalid', now(), '{"full_name":"Otto Other"}'),
  ('c9000000-0000-4000-8000-000000000005', 'crewb81@example.invalid', now(), '{"full_name":"Bea Brushwood"}');
update profiles set role = 'crew', crew_active = true where id in ('c9000000-0000-4000-8000-000000000002', 'c9000000-0000-4000-8000-000000000005');
update profiles set role = 'owner' where id = 'c9000000-0000-4000-8000-000000000003';

-- ---------------------------------------------------------------------------
-- 0. Applying the migration changed no existing row
-- ---------------------------------------------------------------------------
do $$
begin
  -- The seeded demo cleans keep the money they were booked with (migration 9 seed).
  assert (select array_agg(estimated_price || '/' || crew_payout order by id) from jobs where id::text like 'aaaaaaaa-0000-4000-8000-00000000000_')
         = array['632.50/474.38', '210.37/157.78', '729.00/546.75', '991.88/743.91', '1085.60/810.75'], 'seeded jobs untouched';
  assert not exists (select 1 from pg_constraint where conrelid = 'public.jobs'::regclass and contype = 'x'), 'no exclusion constraint on jobs';
end $$;

-- ---------------------------------------------------------------------------
-- 1. A scope change keeps the booked pay rate
-- ---------------------------------------------------------------------------
do $$
declare
  jordan uuid := '22222222-2222-4222-8222-222222222222'; maria uuid := '33333333-3333-4333-8333-333333333333';
  boss uuid := '66666666-6666-4666-8666-666666666666';
  cora uuid := 'c9000000-0000-4000-8000-000000000001'; remy uuid := 'c9000000-0000-4000-8000-000000000002';
  j uuid := 'aaaaaaaa-0000-4000-8000-000000000003'; adj uuid; j2 uuid; j3 uuid; j4 uuid; j5 uuid;
  w timestamptz := date_trunc('hour', now()) + interval '40 days';
begin
  -- The reproduction of FINDINGS.md 1, on a clean booked by the app at 75%.
  perform pg_temp.as_user(jordan);
  perform accept_job(j); perform start_job(j);
  assert (select estimated_price = 729.00 and crew_payout = 546.75 from jobs where id = j);
  perform pg_temp.as_user(boss);
  perform save_rate_card('{"cleaner_pay_pct": 0.60}', (select updated_at from rate_card where id = 1));
  perform pg_temp.as_user(jordan);
  adj := request_scope_adjustment(j, 739, 400, 'ten dollars more');
  perform pg_temp.as_user(maria);
  perform respond_scope_adjustment(adj, true);
  assert (select estimated_price = 739.00 and clean_subtotal = 739.00 and crew_payout = 554.25 and status = 'in_progress' from jobs where id = j),
    format('booked payout + 75%% of the $10, got %s', (select crew_payout from jobs where id = j));
  assert (select (quote ->> 'crew_payout')::numeric = 546.75 from jobs where id = j), 'the stored quote is not rewritten';
  -- A second change, after a pay rise this time: still the booked 75%.
  perform pg_temp.as_user(boss);
  perform save_rate_card('{"cleaner_pay_pct": 0.90}', (select updated_at from rate_card where id = 1));
  perform pg_temp.as_user(jordan);
  adj := request_scope_adjustment(j, 759, 420, 'twenty more');
  perform pg_temp.as_user(maria);
  perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 569.25 from jobs where id = j), 'second change at the booked rate';
  -- A reduction takes back the booked share of what was removed, and no more.
  perform pg_temp.as_user(jordan);
  adj := request_scope_adjustment(j, 659, 300, 'one room less');
  perform pg_temp.as_user(maria);
  perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 494.25 and estimated_price = 659 from jobs where id = j), 'reduction at the booked rate';
  -- Declined: nothing moves.
  perform pg_temp.as_user(jordan);
  adj := request_scope_adjustment(j, 900, 300, 'more');
  perform pg_temp.as_user(maria);
  perform respond_scope_adjustment(adj, false);
  assert (select crew_payout = 494.25 and estimated_price = 659 and status = 'in_progress' from jobs where id = j), 'a declined change changes nothing';
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, true)', adj), 'This request is no longer open');
  perform pg_temp.as_user(jordan);
  perform pg_temp.fails(format('select public.respond_scope_adjustment(%L, true)', adj), 'Not your job');

  -- Rush and travel: the rate is the share of (clean + rush); the travel share is not re-rated.
  perform pg_temp.as_nobody();
  j2 := pg_temp.mkjob(cora, remy, 'accepted', w, w + interval '3 hours', 262, 199.50);
  update jobs set clean_subtotal = 200, rush_fee = 50, travel_fee = 12, travel_fee_cleaner = 12,
    quote = '{"clean_subtotal": 200, "rush_fee": 50, "travel_fee_cleaner": 12, "crew_payout": 199.50}' where id = j2;
  assert private.job_pay_pct((select jobs from jobs where id = j2)) = 0.750;
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j2, 302, 200, 'bigger');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 229.50 and clean_subtotal = 240 and status = 'accepted' from jobs where id = j2), 'rush + travel';
  -- The price can fall below the clean's own subtotal only to zero; the payout never below the travel share.
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j2, 5, 20, 'almost nothing');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select clean_subtotal = 0 and crew_payout = 49.50 from jobs where id = j2), (select crew_payout::text from jobs where id = j2);

  -- A job from before quotes were stored: the rate comes from its own columns, not the rate card (now 90%).
  perform pg_temp.as_nobody();
  j3 := pg_temp.mkjob(cora, remy, 'accepted', w + interval '1 day', null, 400, 300);
  update jobs set quote = null where id = j3;
  assert private.job_pay_pct((select jobs from jobs where id = j3)) = 0.750;
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j3, 420, 200, 'more');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 315.00 from jobs where id = j3), 'legacy job: rate from its own payout / subtotal';
  -- The quote wins over the columns once a change has moved the columns.
  assert private.job_pay_pct((select jobs from jobs where id = j)) = 0.750, 'the quote keeps the booked rate after changes';
  -- A clean whose columns were already re-rated by the old code (60%) while its quote says 75%:
  -- the next change is paid at the booked 75%, and what is there is not rewritten.
  perform pg_temp.as_nobody();
  j4 := pg_temp.mkjob(cora, remy, 'accepted', w + interval '4 days', null, 410, 246);
  update jobs set quote = '{"clean_subtotal": 400, "rush_fee": 0, "travel_fee_cleaner": 0, "crew_payout": 300}' where id = j4;
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j4, 430, 200, 'more');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 261.00 from jobs where id = j4), 'booked rate from the quote, on the difference only';
  -- A booked payout that was rounded (632.50 x 75% = 474.375 -> 474.38): the rate is still exactly 75%.
  perform pg_temp.as_nobody();
  delete from jobs where id = j4;
  j4 := pg_temp.mkjob(cora, remy, 'accepted', w + interval '4 days', null, 632.50, 474.38);
  assert private.job_pay_pct((select jobs from jobs where id = j4)) = 0.750;
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j4, 1632.50, 600, 'a lot more');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 1224.38 from jobs where id = j4), 'a rounded booked payout does not bend the rate';
  perform pg_temp.as_nobody();
  delete from jobs where id = j4;
  -- A payout that no three-decimal rate reproduces: the plain ratio.
  perform pg_temp.as_nobody();
  j4 := pg_temp.mkjob(cora, remy, 'accepted', w + interval '2 days', null, 200, 123.45);
  assert private.job_pay_pct((select jobs from jobs where id = j4)) = 123.45 / 200.0;
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j4, 300, 200, 'more');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 123.45 + 61.73 from jobs where id = j4), 'odd ratio';
  -- Nothing to derive a rate from (clean + rush = 0): today's rate card is all there is.
  perform pg_temp.as_nobody();
  j5 := pg_temp.mkjob(cora, remy, 'accepted', w + interval '3 days', null, 0, 0);
  update jobs set quote = null where id = j5;
  perform pg_temp.as_user(remy); adj := request_scope_adjustment(j5, 50, 60, 'something');
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 45.00 from jobs where id = j5), 'zero-value clean: rate card';
  perform pg_temp.as_nobody();
  assert not has_function_privilege('authenticated', 'private.job_pay_pct(public.jobs)', 'execute');
  update rate_card set cleaner_pay_pct = 0.75 where id = 1;
  delete from jobs where id in (j2, j3, j4, j5);
end $$;

-- Cleans paid with a plan credit: the customer pays nothing for the clean itself
-- (clean_subtotal = 0) while the cleaner is paid on its full value (quote.full_value). The
-- booked rate is the share of (full value + rush). The app does not offer a scope change on a
-- credit clean (request_scope_adjustment refuses), so the requests here are written directly:
-- the answer must be right whichever way such a request came to exist.
create function pg_temp.scope(p_job uuid, p_delta numeric) returns uuid language plpgsql as $$
declare v_id uuid;
begin
  insert into public.scope_adjustments (job_id, proposed_price, proposed_duration_mins, reason, prev_status)
  select id, estimated_price + p_delta, 200, 'fixture', status from public.jobs where id = p_job returning id into v_id;
  update public.jobs set status = 'scope_adjustment_pending' where id = p_job;
  return v_id;
end $$;
do $$
declare
  cora uuid := 'c9000000-0000-4000-8000-000000000001'; remy uuid := 'c9000000-0000-4000-8000-000000000002';
  w timestamptz := date_trunc('hour', now()) + interval '50 days';
  j uuid; k uuid; steps numeric[] := array[40, 40, -80]; want numeric[]; i integer; adj uuid;
begin
  perform pg_temp.as_nobody();
  update rate_card set cleaner_pay_pct = 0.60 where id = 1;   -- booked at 75%, answered at 60%

  -- (1) credit clean, full value 400, travel 10 (5 to the cleaner): price 10, payout 300 + 5.
  j := pg_temp.mkjob(cora, remy, 'accepted', w, null, 10, 305);
  update jobs set booking_type = 'credit_deep', service_tier = 'deep', credits_redeemed = 1, clean_subtotal = 0, travel_fee = 10, travel_fee_cleaner = 5,
    quote = '{"clean_subtotal": 0, "full_value": 400, "rush_fee": 0, "travel_fee": 10, "travel_fee_cleaner": 5, "crew_payout": 305, "total": 10}' where id = j;
  assert private.job_pay_pct((select jobs from jobs where id = j)) = 0.750, 'credit clean: 300 of 400';
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.request_scope_adjustment(%L, 50, 200, ''more'')', j), 'Scope changes aren''t available on credit-redeemed cleans');
  -- (2) the same with a rush fee of 100: price 110, payout 75% of 500 + 5.
  perform pg_temp.as_nobody();
  k := pg_temp.mkjob(cora, remy, 'accepted', w + interval '1 day', null, 110, 380);
  update jobs set booking_type = 'credit_deep', service_tier = 'deep', credits_redeemed = 1, clean_subtotal = 0, rush = true, rush_fee = 100, travel_fee = 10, travel_fee_cleaner = 5,
    quote = '{"clean_subtotal": 0, "full_value": 400, "rush_fee": 100, "travel_fee": 10, "travel_fee_cleaner": 5, "crew_payout": 380, "total": 110}' where id = k;
  assert private.job_pay_pct((select jobs from jobs where id = k)) = 0.750, 'credit clean with rush: 375 of 500';
  -- +40, +40 again, then -80: 75% of each change, and back to exactly the booked payout.
  want := array[335, 365, 305];
  for i in 1..3 loop
    perform pg_temp.as_nobody(); adj := pg_temp.scope(j, steps[i]);
    perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
    assert (select crew_payout = want[i] and status = 'accepted' from jobs where id = j),
      format('credit clean, step %s (%s): payout %s, expected %s', i, steps[i], (select crew_payout from jobs where id = j), want[i]);
  end loop;
  assert (select estimated_price = 10 and clean_subtotal = 0 and crew_payout = (quote ->> 'crew_payout')::numeric from jobs where id = j), 'back where it was booked';
  want := array[410, 440, 380];
  for i in 1..3 loop
    perform pg_temp.as_nobody(); adj := pg_temp.scope(k, steps[i]);
    perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
    assert (select crew_payout = want[i] from jobs where id = k),
      format('credit clean with rush, step %s (%s): payout %s, expected %s', i, steps[i], (select crew_payout from jobs where id = k), want[i]);
  end loop;
  assert (select estimated_price = 110 and clean_subtotal = 0 and rush_fee = 100 and crew_payout = (quote ->> 'crew_payout')::numeric from jobs where id = k);

  -- (3) legacy credit cleans with no quote: nothing says what they are worth, so the columns
  -- (clean 0 + rush) cannot give the rate. Today's rate card (60%) is used, never 100%.
  perform pg_temp.as_nobody();
  update jobs set quote = null where id in (j, k);
  assert private.job_pay_pct((select jobs from jobs where id = j)) = 0.600, 'no quote, clean 0, no rush: rate card';
  assert private.job_pay_pct((select jobs from jobs where id = k)) = 0.600, 'no quote, clean 0, rush 100, share 375: rate card, not 100%';
  want := array[404, 428, 380];
  for i in 1..3 loop
    perform pg_temp.as_nobody(); adj := pg_temp.scope(k, steps[i]);
    perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
    assert (select crew_payout = want[i] from jobs where id = k),
      format('legacy credit clean with rush, step %s (%s): payout %s, expected %s', i, steps[i], (select crew_payout from jobs where id = k), want[i]);
  end loop;
  perform pg_temp.as_nobody(); adj := pg_temp.scope(j, 40);
  perform pg_temp.as_user(cora); perform respond_scope_adjustment(adj, true);
  assert (select crew_payout = 329 from jobs where id = j), format('legacy credit clean: %s', (select crew_payout from jobs where id = j));
  -- A share that is exactly the whole base is a rate of 100%, not a fallback.
  perform pg_temp.as_nobody();
  update jobs set clean_subtotal = 200, rush_fee = 0, travel_fee_cleaner = 0, crew_payout = 200 where id = j;
  assert private.job_pay_pct((select jobs from jobs where id = j)) = 1;
  update rate_card set cleaner_pay_pct = 0.75 where id = 1;
  delete from jobs where id in (j, k);
end $$;

-- ---------------------------------------------------------------------------
-- 2. One cleaner, one clean per arrival window
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c9000000-0000-4000-8000-000000000001'; remy uuid := 'c9000000-0000-4000-8000-000000000002';
  boss uuid := 'c9000000-0000-4000-8000-000000000003'; otto uuid := 'c9000000-0000-4000-8000-000000000004';
  bea uuid := 'c9000000-0000-4000-8000-000000000005';
  w timestamptz := date_trunc('hour', now()) + interval '20 days';
  a uuid; b uuid; c uuid; d uuid; e uuid; f uuid; g uuid; h uuid; x uuid; v_key bigint;
  c_mine constant text := 'You already have a clean in this arrival window. Hand that one back first, or pick a different clean.';
  c_assign constant text := 'This cleaner already has a clean in this arrival window. Reassign that clean first, or choose another cleaner.';
  c_move constant text := 'The cleaner on this clean already has another clean in that arrival window. Choose another time, or reassign one of the two cleans first.';
  c_cust constant text := 'Your cleaner isn''t free in that arrival window. Choose another time, or message us.';
begin
  perform pg_temp.as_nobody();
  a := pg_temp.mkjob(cora, null, 'open', w, w + interval '3 hours');
  b := pg_temp.mkjob(otto, null, 'open', w + interval '1 hour', w + interval '4 hours');       -- overlaps a
  c := pg_temp.mkjob(otto, null, 'open', w + interval '3 hours', w + interval '6 hours');      -- starts when a ends
  d := pg_temp.mkjob(otto, null, 'open', w - interval '1 hour', null);                         -- no end: 2 hours, overlaps a
  e := pg_temp.mkjob(otto, null, 'open', w - interval '2 hours', null);                        -- no end: ends when a starts
  f := pg_temp.mkjob(otto, null, 'open', w - interval '3 hours', w);                           -- ends when a starts, overlaps e
  g := pg_temp.mkjob(otto, null, 'open', w + interval '1 hour', w + interval '2 hours');       -- inside a
  h := pg_temp.mkjob(otto, null, 'open', w - interval '1 hour', w + interval '5 hours');       -- around a

  -- accept_job
  perform pg_temp.as_user(remy);
  perform accept_job(a);
  v_key := hashtextextended('crew_schedule:' || remy::text, 0);
  assert exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted
                   and ((classid::bigint << 32) | objid::bigint) = v_key), 'accepting takes the cleaner''s calendar lock';
  perform pg_temp.fails(format('select public.accept_job(%L)', b), c_mine, 'CS012');
  assert pg_temp.detail_of(format('select public.accept_job(%L)', b), 'CS012') = a::text, 'the detail names the clean in the way';
  perform pg_temp.fails(format('select public.accept_job(%L)', d), c_mine, 'CS012');
  perform pg_temp.fails(format('select public.accept_job(%L)', g), c_mine, 'CS012');
  perform pg_temp.fails(format('select public.accept_job(%L)', h), c_mine, 'CS012');
  assert (select count(*) = 4 from jobs where id in (b, d, g, h) and status = 'open' and crew_id is null), 'a refused accept changes nothing';
  perform accept_job(c); perform accept_job(e);                   -- windows that only touch are fine
  perform pg_temp.fails(format('select public.accept_job(%L)', f), c_mine, 'CS012'); -- f overlaps e (not a)
  assert pg_temp.detail_of(format('select public.accept_job(%L)', f), 'CS012') = e::text;
  perform pg_temp.fails(format('select public.accept_job(%L)', a), 'This job was already taken');
  perform pg_temp.fails(format('select public.accept_job(%L)', gen_random_uuid()), 'This job was already taken');
  -- Another cleaner is not affected.
  perform pg_temp.as_user(bea);
  perform accept_job(b);
  perform pg_temp.fails(format('select public.accept_job(%L)', a), 'This job was already taken'); -- taken, and it would overlap b: taken answers
  perform pg_temp.fails(format('select public.accept_job(%L)', g), c_mine, 'CS012');
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.accept_job(%L)', d), 'Only crews can accept jobs');

  -- assign_job: the same refusal for the owner, no override
  perform pg_temp.as_user(boss);
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', d, remy), c_assign, 'CS012');
  assert pg_temp.detail_of(format('select public.assign_job(%L, %L)', d, remy), 'CS012') = e::text, 'the earliest clean in the way (d overlaps e and a)';
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', b, remy), c_assign, 'CS012'); -- taking it from Bea
  assert (select crew_id = bea and status = 'accepted' from jobs where id = b), 'a refused assignment changes nothing';
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', g, bea), c_assign, 'CS012');
  assert pg_temp.detail_of(format('select public.assign_job(%L, %L)', g, bea), 'CS012') = b::text;
  perform assign_job(a, remy);                                   -- already theirs: nothing to refuse
  perform assign_job(d, bea);                                    -- d (w-1h..w+1h) and b (w+1h..) only touch
  assert jsonb_path_query_array(crew_busy(g), '$[*].crew_id') = jsonb_build_array(remy, bea), crew_busy(g)::text;
  assert crew_busy(g) @> jsonb_build_array(jsonb_build_object('crew_id', remy, 'job_id', a)), 'crew_busy names the clean in the way';
  assert crew_busy(f) = jsonb_build_array(jsonb_build_object('crew_id', remy, 'job_id', e), jsonb_build_object('crew_id', bea, 'job_id', d)), crew_busy(f)::text;
  assert crew_busy(c) = jsonb_build_array(jsonb_build_object('crew_id', bea, 'job_id', b)), 'a clean is never in its own way: Remy, who has c, is not listed';
  -- Reassign the other clean first, then it works.
  perform assign_job(a, null);
  perform assign_job(g, remy);
  perform pg_temp.fails(format('select public.assign_job(%L, %L)', a, remy), c_assign, 'CS012');
  perform assign_job(g, null);
  perform assign_job(a, remy);
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.crew_busy(%L)', g), 'Owners only');
  perform pg_temp.as_user(boss);
  perform pg_temp.fails(format('select public.crew_busy(%L)', gen_random_uuid()), 'Job not found');

  -- reschedule_job
  perform pg_temp.as_nobody();
  x := pg_temp.mkjob(cora, remy, 'accepted', w + interval '5 days', w + interval '5 days 3 hours');
  perform pg_temp.as_user(boss);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', x, w + interval '2 hours', w + interval '4 hours'), c_move, 'CS012');
  assert pg_temp.detail_of(format('select public.reschedule_job(%L, %L, %L)', x, w + interval '2 hours', w + interval '4 hours'), 'CS012') = a::text;
  perform pg_temp.as_user(cora);
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', x, w + interval '2 hours', w + interval '4 hours'), c_cust, 'CS012');
  assert pg_temp.detail_of(format('select public.reschedule_job(%L, %L, %L)', x, w + interval '2 hours', w + interval '4 hours'), 'CS012') = '',
    'a customer is not told which clean';
  assert (select scheduled_window = w + interval '5 days' from jobs where id = x), 'a refused move changes nothing';
  perform reschedule_job(x, w + interval '6 hours', w + interval '8 hours');   -- right after c: fine
  assert (select scheduled_window = w + interval '6 hours' from jobs where id = x);
  perform reschedule_job(x, w + interval '6 hours', w + interval '8 hours');   -- same window again: nothing to check
  perform reschedule_job(x, w + interval '7 hours', w + interval '9 hours');   -- a clean is never in its own way
  assert (select scheduled_window = w + interval '7 hours' from jobs where id = x);
  -- A clean without a cleaner can be moved anywhere.
  perform pg_temp.as_user(boss);
  perform reschedule_job(g, w, w + interval '3 hours');
  -- The earlier refusals still come first.
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', x, w + interval '2 hours', w + interval '2 hours'), 'Choose a new arrival window');

  -- What holds a window: accepted, started, waiting on a price change. Not: submitted, touch-up, done, cancelled.
  perform pg_temp.as_nobody();
  update jobs set status = 'open', crew_id = null, accepted_at = null where id in (b, d, g);
  update jobs set scheduled_window = w + interval '1 hour', scheduled_end = w + interval '2 hours' where id = g;
  update jobs set status = 'in_progress' where id = a;
  perform pg_temp.as_user(remy); perform pg_temp.fails(format('select public.accept_job(%L)', g), c_mine, 'CS012');
  perform pg_temp.as_nobody(); update jobs set status = 'scope_adjustment_pending' where id = a;
  perform pg_temp.as_user(remy); perform pg_temp.fails(format('select public.accept_job(%L)', g), c_mine, 'CS012');
  perform pg_temp.as_nobody(); update jobs set status = 'pending_review' where id = a;
  perform pg_temp.as_user(remy); perform accept_job(g); perform release_job(g);
  perform pg_temp.as_nobody(); update jobs set status = 'touch_up' where id = a;
  perform pg_temp.as_user(remy); perform accept_job(g); perform release_job(g);
  perform pg_temp.as_nobody(); update jobs set status = 'completed' where id = a;
  perform pg_temp.as_user(remy); perform accept_job(g); perform release_job(g);
  perform pg_temp.as_nobody(); update jobs set status = 'cancelled' where id = a;
  perform pg_temp.as_user(remy); perform accept_job(g); perform release_job(g);

  -- Pairs that overlapped before the rule keep working: start, same-cleaner assign, same-window
  -- move, hand back. Only a new accept, assignment or move is checked.
  perform pg_temp.as_nobody();
  update jobs set status = 'accepted', crew_id = remy, accepted_at = now() where id in (a, b);
  perform pg_temp.as_user(boss);
  perform assign_job(b, remy);
  perform reschedule_job(b, w + interval '1 hour', w + interval '4 hours');
  perform pg_temp.fails(format('select public.reschedule_job(%L, %L, %L)', b, w + interval '2 hours', w + interval '4 hours'), c_move, 'CS012');
  perform reschedule_job(b, w + interval '10 days', w + interval '10 days 2 hours');  -- moving it out of the way is the fix
  perform pg_temp.as_nobody();
  update jobs set scheduled_window = w + interval '1 hour', scheduled_end = w + interval '4 hours' where id = b;
  perform pg_temp.as_user(remy);
  perform start_job(a); perform start_job(b);
  assert (select count(*) = 2 from jobs where id in (a, b) and status = 'in_progress');
  perform pg_temp.as_nobody();
  update jobs set status = 'accepted' where id = b;
  perform pg_temp.as_user(remy);
  perform release_job(b);
  perform pg_temp.as_nobody();
  assert not has_function_privilege('authenticated', 'private.crew_window_conflict(uuid,uuid,timestamptz,timestamptz)', 'execute')
     and not has_function_privilege('authenticated', 'private.lock_crew_schedule(uuid)', 'execute');
  delete from jobs where customer_id in (cora, otto);
end $$;

-- ---------------------------------------------------------------------------
-- 3. No-shows from the start of the arrival window
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c9000000-0000-4000-8000-000000000001'; remy uuid := 'c9000000-0000-4000-8000-000000000002';
  boss uuid := 'c9000000-0000-4000-8000-000000000003';
  early uuid; started uuid; edge uuid; late uuid; openj uuid; inprog uuid; mid uuid;
  c_cust constant text := 'A customer no-show can only be recorded once the arrival window has started. To call this clean off before then, cancel it instead.';
  c_crew constant text := 'A cleaner no-show can only be recorded once the arrival window has started. Before then, unassign or reassign the clean instead.';
begin
  perform pg_temp.as_nobody();
  early := pg_temp.mkjob(cora, remy, 'accepted', now() + interval '3 days', now() + interval '3 days 3 hours');
  edge := pg_temp.mkjob(cora, remy, 'accepted', now() + interval '1 second', now() + interval '3 hours');
  started := pg_temp.mkjob(cora, remy, 'accepted', now(), now() + interval '3 hours');   -- starts this instant
  late := pg_temp.mkjob(cora, remy, 'accepted', now() - interval '5 hours', now() - interval '2 hours');
  inprog := pg_temp.mkjob(cora, remy, 'in_progress', now() + interval '1 hour', now() + interval '4 hours');
  openj := pg_temp.mkjob(cora, null, 'open', now() + interval '3 days', now() + interval '3 days 3 hours');
  perform pg_temp.as_user(boss);
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', early), c_cust, 'CS013');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', early), c_crew, 'CS013');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', edge), c_cust, 'CS013');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', edge), c_crew, 'CS013');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', inprog), c_cust, 'CS013'); -- started early, window not yet
  assert (select count(*) = 3 from jobs where id in (early, edge, inprog) and status in ('accepted', 'in_progress') and crew_id = remy)
     and not exists (select 1 from payments where job_id in (early, edge, inprog)), 'a refused no-show changes nothing';
  -- The status rules still answer first.
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', openj), 'A customer no-show can only be reported on an assigned or started clean');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', openj), 'A crew no-show can only be reported on an assigned clean that has not started');
  perform pg_temp.fails(format('select public.report_no_show(%L, ''crew'')', inprog), 'A crew no-show can only be reported on an assigned clean that has not started');
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.report_no_show(%L, ''customer'')', late), 'Owners only');
  perform pg_temp.as_user(boss);
  -- Before the window the owner cancels (customer) or unassigns (cleaner) instead.
  perform owner_cancel_job(early, true, 'customer called ahead');
  perform assign_job(edge, null);
  -- From the first instant of the window on, both are recorded as before.
  perform report_no_show(started, 'customer');
  assert (select status = 'cancelled' and cancel_reason = 'Customer no-show' from jobs where id = started);
  assert (select count(*) = 1 from payments where job_id = started and kind = 'forfeit'), 'the deposit is kept as before';
  assert not exists (select 1 from payments where job_id = started and kind = 'cancel_fee'), 'kept deposit (100) covers the fee (40): 0.8.0 logic intact';
  perform report_no_show(late, 'crew');
  assert (select status = 'open' and crew_id is null from jobs where id = late);
  perform pg_temp.as_nobody();
  mid := pg_temp.mkjob(cora, remy, 'accepted', now() - interval '10 minutes', now() + interval '3 hours');
  perform pg_temp.as_user(boss);
  perform report_no_show(mid, 'crew');   -- ten minutes into the window is enough
  assert (select status = 'open' and crew_id is null from jobs where id = mid);
  assert (select note = 'Crew no-show: Remy Cleaner' from job_owner_notes where job_id = late);
  -- A fee larger than the kept deposit is still charged for the shortfall (simulated mode: recorded).
  perform pg_temp.as_nobody();
  update jobs set scheduled_window = now() - interval '1 minute', late_cancel_fee = 130 where id = inprog;
  perform pg_temp.as_user(boss);
  perform report_no_show(inprog, 'customer');
  assert (select amount = 30 from payments where job_id = inprog and kind = 'cancel_fee'), 'shortfall of the late fee';
  perform pg_temp.as_nobody();
  delete from jobs where customer_id = cora;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Submit needs a Before and an After photo for every room
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c9000000-0000-4000-8000-000000000001'; remy uuid := 'c9000000-0000-4000-8000-000000000002';
  bea uuid := 'c9000000-0000-4000-8000-000000000005';
  j uuid; legacy uuid; one uuid; r uuid[]; d jsonb; x jsonb;
  dirty constant text := '/demo/rooms/kitchen-dirty.svg'; clean constant text := '/demo/rooms/kitchen-clean.svg';
begin
  perform pg_temp.as_nobody();
  j := pg_temp.mkjob(cora, remy, 'in_progress', now() - interval '1 hour', now() + interval '2 hours');
  insert into job_rooms (job_id, room_name, sort_order) values
    (j, 'Kitchen', 0), (j, 'Bathroom 1', 1), (j, 'Hall', 2), (j, 'Bedroom 2', 3), (j, 'Den', 4);
  r := array(select id from job_rooms where job_id = j order by sort_order);
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.submit_job(%L)', j),
    'Add a Before photo for Kitchen, Bathroom 1, Hall and 2 more rooms, and an After photo for Kitchen, Bathroom 1, Hall and 2 more rooms before you submit.', 'CS014');
  d := pg_temp.detail_of(format('select public.submit_job(%L)', j), 'CS014')::jsonb;
  assert d -> 'before' = to_jsonb(r) and d -> 'after' = to_jsonb(r), d::text;
  -- After photos only: what used to be enough.
  perform crew_update_room(r[1], null, clean, true); perform crew_update_room(r[2], null, clean, true);
  perform crew_update_room(r[3], null, clean, true); perform crew_update_room(r[4], null, clean, true);
  perform pg_temp.fails(format('select public.submit_job(%L)', j),
    'Add a Before photo for Kitchen, Bathroom 1, Hall and 2 more rooms, and an After photo for Den before you submit.', 'CS014');
  perform crew_update_room(r[5], null, clean, true);
  perform pg_temp.fails(format('select public.complete_job(%L)', j),
    'Add a Before photo for Kitchen, Bathroom 1, Hall and 2 more rooms before you submit.', 'CS014');
  assert (select status = 'in_progress' and submitted_at is null from jobs where id = j), 'a refused submit changes nothing';
  -- A Before photo counts whether it is the room's own or one in its gallery; rooms that
  -- already have their After photo (and are ticked done) still take one.
  perform crew_update_room(r[1], dirty);
  perform add_job_photo(r[3], 'before', null, dirty);
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Add a Before photo for Bathroom 1, Bedroom 2 and Den before you submit.', 'CS014');
  d := pg_temp.detail_of(format('select public.submit_job(%L)', j), 'CS014')::jsonb;
  assert d = jsonb_build_object('before', jsonb_build_array(r[2], r[4], r[5]), 'after', '[]'::jsonb), d::text;
  perform add_job_photo(r[2], 'after', null, clean);             -- an extra After photo is not a Before photo
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Add a Before photo for Bathroom 1, Bedroom 2 and Den before you submit.', 'CS014');
  perform crew_update_room(r[2], dirty);
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Add a Before photo for Bedroom 2 and Den before you submit.', 'CS014');
  perform add_job_photo(r[4], 'before', 'Counters', dirty);
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Add a Before photo for Den before you submit.', 'CS014');
  perform pg_temp.as_user(bea);
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Not your job');
  perform pg_temp.fails(format('select public.crew_update_room(%L, %L)', r[5], dirty), 'Not your job');
  perform pg_temp.as_user(remy);
  perform crew_update_room(r[5], dirty);
  x := submit_job(j);
  assert (select status = 'pending_review' and submitted_at is not null from jobs where id = j) and (x ->> 'touch_up')::boolean is false;
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Job is not in progress');

  -- A touch-up is re-submitted on its After photos alone.
  perform pg_temp.as_user(cora);
  perform review_job(j, false, jsonb_build_array(jsonb_build_object('room_id', r[2], 'note', 'streaks')));
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.submit_job(%L)', j), 'Add an After photo for Bathroom 1 before you submit.', 'CS014');
  perform crew_update_room(r[2], null, clean || '?retake', true);
  x := submit_job(j);
  assert (x ->> 'touch_up')::boolean and (select status = 'pending_review' from jobs where id = j);

  -- A clean that was started (and photographed) under the old rule: After photos everywhere,
  -- no Before photo. The cleaner adds them, in either way, and submits.
  perform pg_temp.as_nobody();
  legacy := pg_temp.mkjob(cora, remy, 'in_progress', now() - interval '2 hours', now() + interval '1 hour');
  insert into job_rooms (job_id, room_name, sort_order, crew_after_photo_url, is_completed) values
    (legacy, 'Kitchen', 0, clean, true), (legacy, 'Bath', 1, clean, true);
  r := array(select id from job_rooms where job_id = legacy order by sort_order);
  perform pg_temp.as_user(remy);
  perform pg_temp.fails(format('select public.submit_job(%L)', legacy), 'Add a Before photo for Kitchen and Bath before you submit.', 'CS014');
  perform crew_update_room(r[1], dirty);
  perform add_job_photo(r[2], 'before', null, dirty);
  assert (select bool_and(crew_after_photo_url = clean and is_completed) from job_rooms where job_id = legacy), 'adding a Before photo keeps the After photo and the tick';
  perform submit_job(legacy);
  -- ...also while a price change is waiting, and a legacy clean in touch-up needs none at all.
  perform pg_temp.as_nobody();
  one := pg_temp.mkjob(cora, remy, 'scope_adjustment_pending', now() - interval '2 hours', now() + interval '1 hour');
  insert into job_rooms (job_id, room_name, sort_order, crew_after_photo_url) values (one, 'Kitchen', 0, clean);
  perform pg_temp.as_user(remy);
  perform crew_update_room((select id from job_rooms where job_id = one), dirty);
  perform pg_temp.fails(format('select public.submit_job(%L)', one), 'Job is not in progress');
  perform pg_temp.as_nobody();
  update jobs set status = 'touch_up' where id = one;
  update job_rooms set crew_before_photo_url = null where job_id = one;
  perform pg_temp.as_user(remy);
  perform submit_job(one);
  -- Completed cleans without Before photos stay as they are.
  perform pg_temp.as_nobody();
  assert not has_function_privilege('authenticated', 'private.room_list(text[])', 'execute');
  assert private.room_list('{}') = '' and private.room_list('{A}') = 'A' and private.room_list('{A,B}') = 'A and B'
     and private.room_list('{A,B,C}') = 'A, B and C' and private.room_list('{A,B,C,D}') = 'A, B, C and 1 more room'
     and private.room_list('{A,B,C,D,E}') = 'A, B, C and 2 more rooms';
  delete from jobs where customer_id = cora;
end $$;

-- ---------------------------------------------------------------------------
-- 5. Paged lists
-- ---------------------------------------------------------------------------
do $$
declare
  cora uuid := 'c9000000-0000-4000-8000-000000000001'; remy uuid := 'c9000000-0000-4000-8000-000000000002';
  boss uuid := 'c9000000-0000-4000-8000-000000000003'; otto uuid := 'c9000000-0000-4000-8000-000000000004';
  bea uuid := 'c9000000-0000-4000-8000-000000000005';
  st text[] := array['open', 'accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up', 'completed', 'cancelled'];
  base timestamptz := date_trunc('day', now() at time zone 'America/Detroit') at time zone 'America/Detroit';
  i integer; s text; v_status text; got uuid[]; want uuid[]; p jsonb; p2 jsonb; c jsonb; row jsonb; v_new uuid; lim integer;
  d1 date; d2 date;
begin
  perform pg_temp.as_nobody();
  delete from jobs where true;   -- the five seeded cleans: this section counts everything (rolled back)
  -- 97 cleans, eight statuses, two customers, two cleaners, many sharing a window (ties on the sort key).
  for i in 1..97 loop
    v_status := st[1 + i % 8];
    perform pg_temp.mkjob(case when i % 3 = 0 then otto else cora end,
      case when v_status = 'open' then null when (i / 8) % 2 = 0 then remy else bea end, v_status,
      base + make_interval(days => (i % 23) - 11, hours => 9 + (i % 2) * 4), null,
      100 + i, 70 + i, case when i % 5 = 0 then (i || ' Elm_Street 50%, Saline') else (i || ' Oak Avenue, Ypsilanti') end);
  end loop;
  update jobs set completed_at = scheduled_window + interval '5 hours', approved_at = case when estimated_price::int % 2 = 0 then scheduled_window + interval '6 hours' end,
    tip_amount = case when estimated_price::int % 3 = 0 then 12.5 else 0 end, travel_fee_cleaner = 3 where status = 'completed';
  update jobs set submitted_at = scheduled_window + interval '4 hours' where status = 'pending_review';
  update jobs set cancelled_at = scheduled_window - interval '1 day' where status = 'cancelled';
  insert into job_rooms (job_id, room_name, sort_order) select id, 'Kitchen', 1 from jobs;
  insert into job_rooms (job_id, room_name, sort_order) select id, 'Bath', 0 from jobs where customer_id = cora;
  update profiles set subscription_plan = 'plus' where id = otto;

  -- ---- owner_jobs_page: every filter, several page sizes: the table's own order, no row twice, none missing
  perform pg_temp.as_user(boss);
  foreach lim in array array[1, 7, 30, 100] loop
    continue when lim = 1; -- (limit 1 is walked below on a filtered list)
    want := array(select id from jobs order by scheduled_window desc, id desc);
    got := pg_temp.walk('public.owner_jobs_page(', lim);
    assert got = want, format('all jobs, limit %s: %s of %s', lim, cardinality(got), cardinality(want));
  end loop;
  assert cardinality(want) = 97 and (select count(distinct x) from unnest(got) x) = 97;
  foreach s in array st || array['active', 'all'] loop
    want := array(select id from jobs where case s when 'all' then true
                    when 'active' then status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up')
                    else status = s end order by scheduled_window desc, id desc);
    got := pg_temp.walk(format('public.owner_jobs_page(p_status => %L,', s), 5);
    assert got = want and cardinality(want) > 0, format('status %s: %s of %s', s, cardinality(got), cardinality(want));
  end loop;
  got := pg_temp.walk('public.owner_jobs_page(p_status => ''touch_up'',', 1);
  assert got = array(select id from jobs where status = 'touch_up' order by scheduled_window desc, id desc), 'one row a page';
  perform pg_temp.fails('select public.owner_jobs_page(p_status => ''done'')', 'Unknown status filter');
  -- The limit is clamped to 1..100; the default is 30.
  assert jsonb_array_length(owner_jobs_page() -> 'rows') = 30 and (owner_jobs_page() ->> 'has_more')::boolean;
  assert jsonb_array_length(owner_jobs_page(p_limit => 0) -> 'rows') = 1 and jsonb_array_length(owner_jobs_page(p_limit => -5) -> 'rows') = 1;
  assert jsonb_array_length(owner_jobs_page(p_limit => 100000) -> 'rows') = 97 and not (owner_jobs_page(p_limit => 100000) ->> 'has_more')::boolean;
  assert jsonb_array_length(owner_jobs_page(p_limit => null) -> 'rows') = 30;
  -- A page of exactly the rows that are left says so.
  p := owner_jobs_page(p_status => 'open', p_limit => (select count(*)::int from jobs where status = 'open'));
  assert not (p ->> 'has_more')::boolean and p -> 'next_before' = 'null'::jsonb;
  -- A cursor without an id starts strictly before that time.
  p := owner_jobs_page(p_before => base + interval '9 hours', p_limit => 100);
  assert (select count(*) from jsonb_array_elements(p -> 'rows')) = (select count(*) from jobs where scheduled_window < base + interval '9 hours');
  -- The row: every job column the screens read, the three names, and not the heavy columns.
  p := owner_jobs_page(p_status => 'accepted', p_limit => 1); row := p -> 'rows' -> 0;
  assert row ?& array['id', 'customer_id', 'crew_id', 'status', 'booking_type', 'service_tier', 'scheduled_window', 'scheduled_end',
    'estimated_price', 'estimated_duration_mins', 'crew_payout', 'clean_subtotal', 'travel_fee', 'travel_fee_cleaner', 'rush_fee',
    'deposit_amount', 'distance_miles', 'lat', 'lng', 'flooring', 'address', 'tip_amount', 'late_cancel_fee', 'balance_status',
    'deposit_status', 'payments_mode', 'auto_generated', 'created_at', 'updated_at', 'customer_name', 'customer_plan', 'crew_name'], row::text;
  assert not row ? 'quote' and not row ? 'booking_request_hash', 'the heavy columns stay out of a list';
  assert (select count(*) from jsonb_object_keys(row)) = (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'jobs') - 2 + 3,
    'a new jobs column shows up in the list by itself';
  assert jsonb_typeof(row -> 'estimated_price') = 'number' and row ->> 'customer_name' in ('Cora Customer', 'Otto Other')
     and row ->> 'crew_name' in ('Remy Cleaner', 'Bea Brushwood');
  assert (select bool_and((x ->> 'customer_plan') is not distinct from case when x ->> 'customer_name' = 'Otto Other' then 'plus' end
                          and (x ->> 'crew_name' is null) = (x ->> 'crew_id' is null))
          from jsonb_array_elements(owner_jobs_page(p_limit => 100) -> 'rows') x), 'names belong to the row''s people';
  -- A clean added while the owner is paging does not shift the pages.
  p := owner_jobs_page(p_limit => 10);
  perform pg_temp.as_nobody();
  v_new := pg_temp.mkjob(cora, null, 'open', base + interval '300 days', null);
  perform pg_temp.as_user(boss);
  p2 := owner_jobs_page(p_before => (p ->> 'next_before')::timestamptz, p_before_id => (p ->> 'next_before_id')::uuid, p_limit => 10);
  assert not exists (select 1 from jsonb_array_elements(p -> 'rows') x join jsonb_array_elements(p2 -> 'rows') y on x ->> 'id' = y ->> 'id'),
    'page 2 repeats nothing of page 1';
  assert p2 -> 'rows' -> 0 ->> 'id' = (select id::text from jobs where id <> v_new order by scheduled_window desc, id desc offset 10 limit 1);
  perform pg_temp.as_nobody(); delete from jobs where id = v_new; perform pg_temp.as_user(boss);

  -- ---- search: customer name, address, cleaner name; any case; LIKE wildcards are plain characters
  got := pg_temp.walk('public.owner_jobs_page(p_search => ''  oTTo '',', 6);
  assert got = array(select id from jobs where customer_id = otto order by scheduled_window desc, id desc) and cardinality(got) = 32, 'customer name';
  got := pg_temp.walk('public.owner_jobs_page(p_search => ''BRUSHWOOD'',', 6);
  assert got = array(select id from jobs where crew_id = bea order by scheduled_window desc, id desc) and cardinality(got) > 20, 'cleaner name';
  got := pg_temp.walk('public.owner_jobs_page(p_search => ''saline'',', 6);
  assert got = array(select id from jobs where address like '%Saline' order by scheduled_window desc, id desc) and cardinality(got) = 19, 'address';
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''50%'',', 50)) = 19, '% is a plain character';
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''Elm_S'',', 50)) = 19, '_ is a plain character';
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''Elm S'',', 50)) = 0, '_ does not match any character';
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''5%0'',', 50)) = 0, '% does not match any run';
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''\'',', 50)) = 0, 'a backslash is a plain character';
  perform pg_temp.as_nobody();
  update jobs set address = '1 Back\slash Rd, Ypsilanti' where address = '1 Oak Avenue, Ypsilanti';
  update jobs set address = repeat('y', 100) where address = '2 Oak Avenue, Ypsilanti';
  perform pg_temp.as_user(boss);
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''k\S'',', 50)) = 1, 'a backslash in the search finds a backslash';
  assert cardinality(pg_temp.walk(format('public.owner_jobs_page(p_search => %L,', repeat('Y', 100) || 'zzz'), 50)) = 1, 'only the first 100 characters are searched for';
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''nobody of that name'',', 50)) = 0;
  assert cardinality(pg_temp.walk('public.owner_jobs_page(p_search => ''   '',', 50)) = 97, 'blank search = no search';
  got := pg_temp.walk('public.owner_jobs_page(p_status => ''completed'', p_search => ''remy'',', 3);
  assert got = array(select id from jobs where crew_id = remy and status = 'completed' order by scheduled_window desc, id desc) and cardinality(got) > 3, 'search within a tab';
  assert cardinality(pg_temp.walk(format('public.owner_jobs_page(p_search => %L,', repeat('x', 100) || 'otto'), 50)) = 0, 'cut to 100 characters, not refused';

  -- ---- dates: inclusive local days
  d1 := (base at time zone 'America/Detroit')::date - 2; d2 := d1 + 3;
  want := array(select id from jobs where (scheduled_window at time zone 'America/Detroit')::date between d1 and d2 order by scheduled_window desc, id desc);
  got := pg_temp.walk(format('public.owner_jobs_page(p_from => %L, p_to => %L,', d1, d2), 4);
  assert got = want and cardinality(want) between 10 and 40, format('date range: %s of %s', cardinality(got), cardinality(want));
  assert pg_temp.walk(format('public.owner_jobs_page(p_from => %L, p_to => %L,', d1, d1), 50)
         = array(select id from jobs where (scheduled_window at time zone 'America/Detroit')::date = d1 order by scheduled_window desc, id desc), 'one day';
  assert cardinality(pg_temp.walk(format('public.owner_jobs_page(p_from => %L,', d1), 50)) = (select count(*) from jobs where scheduled_window >= d1::timestamp at time zone 'America/Detroit');
  assert cardinality(pg_temp.walk(format('public.owner_jobs_page(p_to => %L,', d1), 50)) = (select count(*) from jobs where scheduled_window < (d1 + 1)::timestamp at time zone 'America/Detroit');
  assert cardinality(pg_temp.walk(format('public.owner_jobs_page(p_from => %L, p_to => %L,', d2, d1), 50)) = 0, 'an empty range is empty';
  -- Days are Detroit days: 11:30 at night belongs to that day, half past midnight to the next.
  perform pg_temp.as_nobody();
  v_new := pg_temp.mkjob(cora, null, 'open', (d2 + time '23:30') at time zone 'America/Detroit', null);
  v_status := pg_temp.mkjob(cora, null, 'open', (d2 + 1 + time '00:30') at time zone 'America/Detroit', null)::text;
  perform pg_temp.as_user(boss);
  got := pg_temp.walk(format('public.owner_jobs_page(p_from => %L, p_to => %L,', d2, d2), 50);
  assert v_new = any (got) and not (v_status::uuid = any (got)), 'local day, late evening';
  got := pg_temp.walk(format('public.owner_jobs_page(p_from => %L, p_to => %L,', d2 + 1, d2 + 1), 50);
  assert v_status::uuid = any (got) and not (v_new = any (got)), 'local day, just after midnight';
  assert (owner_jobs_counts(p_from => d2, p_to => d2) -> 'all' ->> 'count')::int = cardinality(pg_temp.walk(format('public.owner_jobs_page(p_from => %L, p_to => %L,', d2, d2), 50));
  -- With more than 100 cleans, 100 is the most one call returns.
  perform pg_temp.as_nobody();
  perform pg_temp.mkjob(cora, null, 'open', base + interval '200 days', null) from generate_series(1, 8);
  perform pg_temp.as_user(boss);
  p := owner_jobs_page(p_limit => 100000);
  assert jsonb_array_length(p -> 'rows') = 100 and (p ->> 'has_more')::boolean, 'at most 100 rows a call';
  perform pg_temp.as_user(cora);
  assert jsonb_array_length(customer_jobs_page('current') -> 'rows') > 40;
  perform pg_temp.as_nobody();
  delete from jobs where scheduled_window >= base + interval '200 days' or id in (v_new, v_status::uuid);
  perform pg_temp.as_user(boss);

  -- ---- owner_jobs_counts against plain sums
  c := owner_jobs_counts();
  assert (c -> 'all' ->> 'count')::int = 97 and (c -> 'active' ->> 'count')::int = (select count(*) from jobs where status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up'));
  assert (select count(*) from jsonb_object_keys(c -> 'by_status')) = 8;
  foreach s in array st loop
    assert c -> 'by_status' -> s = (select jsonb_build_object('count', count(*), 'value', sum(estimated_price), 'payout', sum(crew_payout),
                                                               'take', sum(estimated_price) - sum(crew_payout), 'deposit', sum(deposit_amount))
                                     from jobs where status = s), format('%s: %s', s, c -> 'by_status' -> s);
  end loop;
  assert c -> 'all' = (select jsonb_build_object('count', count(*), 'value', sum(estimated_price) filter (where status <> 'cancelled'),
                         'payout', sum(crew_payout) filter (where status <> 'cancelled'),
                         'take', sum(estimated_price - crew_payout) filter (where status <> 'cancelled'),
                         'deposit', sum(deposit_amount) filter (where status <> 'cancelled')) from jobs), 'all: cancelled cleans are counted but not their money';
  assert (c -> 'active' ->> 'take')::numeric = (select sum(estimated_price - crew_payout) from jobs where status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up'));
  -- The counts follow the same search and dates as the list.
  c := owner_jobs_counts(p_search => 'otto', p_from => d1, p_to => d2);
  assert (c -> 'all' ->> 'count')::int = cardinality(pg_temp.walk(format('public.owner_jobs_page(p_search => ''otto'', p_from => %L, p_to => %L,', d1, d2), 50))
     and (c -> 'all' ->> 'count')::int between 1 and 31;
  assert (select sum((value ->> 'count')::int) from jsonb_each(c -> 'by_status')) = (c -> 'all' ->> 'count')::int;
  c := owner_jobs_counts(p_search => 'nobody of that name');
  assert c = '{"all": {"count": 0, "value": 0, "payout": 0, "take": 0, "deposit": 0}, "active": {"count": 0, "value": 0, "payout": 0, "take": 0, "deposit": 0}, "by_status": {}}'::jsonb, c::text;

  -- ---- many cleans in the very same window: still each exactly once, at any page size
  perform pg_temp.as_nobody();
  update jobs set scheduled_window = base + interval '9 hours' where status in ('touch_up', 'accepted');
  perform pg_temp.as_user(boss);
  foreach lim in array array[1, 2, 5, 7] loop
    got := pg_temp.walk('public.owner_jobs_page(', lim);
    assert got = array(select id from jobs order by scheduled_window desc, id desc) and cardinality(got) = 97, format('ties, limit %s', lim);
    got := pg_temp.walk('public.owner_jobs_page(p_status => ''active'',', lim);
    assert got = array(select id from jobs where status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up')
                       order by scheduled_window desc, id desc), format('ties in a tab, limit %s', lim);
  end loop;

  -- ---- owner only
  foreach s in array array[cora::text, remy::text] loop
    perform pg_temp.as_user(s::uuid);
    perform pg_temp.fails('select public.owner_jobs_page()', 'Owners only');
    perform pg_temp.fails('select public.owner_jobs_counts()', 'Owners only');
  end loop;
  perform pg_temp.as_nobody();
  perform pg_temp.fails('select public.owner_jobs_page()', 'Owners only');

  -- ---- crew_jobs_page
  perform pg_temp.as_user(remy);
  p := crew_jobs_page();
  assert array(select (x ->> 'id')::uuid from jsonb_array_elements(p -> 'rows') with ordinality t(x, o) order by o)
         = array(select id from jobs where crew_id = remy and status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up')
                 order by scheduled_window, id), 'current: everything in hand, soonest first';
  assert not (p ->> 'has_more')::boolean and jsonb_array_length(p -> 'rows') > 20;
  assert (select bool_and((x ->> 'room_count')::int = case when x ->> 'customer_id' = cora::text then 2 else 1 end
                          and x ->> 'customer_name' = case when x ->> 'customer_id' = cora::text then 'Cora Customer' else 'Otto Other' end
                          and x ->> 'sort_at' = x ->> 'scheduled_window' and not x ? 'quote')
          from jsonb_array_elements(p -> 'rows') x), 'room count, customer name, no quote';
  foreach lim in array array[1, 4, 100] loop
    got := pg_temp.walk('public.crew_jobs_page(p_group => ''completed'',', lim);
    assert got = array(select id from jobs where crew_id = remy and status = 'completed'
                       order by coalesce(approved_at, completed_at, submitted_at, updated_at) desc, id desc) and cardinality(got) >= 5,
      format('completed, limit %s', lim);
    got := pg_temp.walk('public.crew_jobs_page(p_group => ''cancelled'',', lim);
    assert got = array(select id from jobs where crew_id = remy and status = 'cancelled' order by coalesce(cancelled_at, updated_at) desc, id desc)
       and cardinality(got) >= 5, format('cancelled, limit %s', lim);
  end loop;
  p := crew_jobs_page('completed', p_limit => 2);
  assert (p -> 'rows' -> 1 ->> 'sort_at')::timestamptz = (p ->> 'next_before')::timestamptz and p -> 'rows' -> 1 ->> 'id' = p ->> 'next_before_id';
  perform pg_temp.fails('select public.crew_jobs_page(''open'')', 'Unknown list');
  perform pg_temp.fails('select public.crew_jobs_page(null)', 'Unknown list');
  -- Ties on the sort key (same moment): still no row twice.
  perform pg_temp.as_nobody();
  update jobs set approved_at = base, completed_at = base where crew_id = remy and status = 'completed';
  perform pg_temp.as_user(remy);
  got := pg_temp.walk('public.crew_jobs_page(p_group => ''completed'',', 2);
  assert got = array(select id from jobs where crew_id = remy and status = 'completed' order by id desc), 'ties are broken by id';
  -- A cleaner who was switched off still reads their history; nobody else's is ever in it.
  perform pg_temp.as_nobody();
  update profiles set crew_active = false where id = bea;
  perform pg_temp.as_user(bea);
  assert pg_temp.walk('public.crew_jobs_page(p_group => ''completed'',', 50)
         = array(select id from jobs where crew_id = bea and status = 'completed' order by coalesce(approved_at, completed_at, submitted_at, updated_at) desc, id desc);
  perform pg_temp.as_nobody();
  update profiles set crew_active = true where id = bea;
  foreach s in array array[cora::text, boss::text] loop
    perform pg_temp.as_user(s::uuid);
    perform pg_temp.fails('select public.crew_jobs_page()', 'Only crews can list their jobs');
    perform pg_temp.fails('select public.crew_earnings_summary()', 'Only crews can list their jobs');
  end loop;

  -- ---- crew_earnings_summary against plain sums
  perform pg_temp.as_nobody();
  update jobs set approved_at = now() - interval '1 minute', completed_at = now() - interval '1 minute'
  where id = (select id from jobs where crew_id = bea and status = 'completed' order by id limit 1);
  update jobs set approved_at = now() - interval '400 days', completed_at = now() - interval '400 days'
  where id = (select id from jobs where crew_id = bea and status = 'completed' order by id offset 1 limit 1);
  -- one more, earned in the last minute of last week (Sunday night, Detroit time)
  update jobs set approved_at = (date_trunc('week', now() at time zone 'America/Detroit') at time zone 'America/Detroit') - interval '1 minute',
                  completed_at = (date_trunc('week', now() at time zone 'America/Detroit') at time zone 'America/Detroit') - interval '1 minute'
  where id = (select id from jobs where crew_id = bea and status = 'completed' order by id offset 2 limit 1);
  perform pg_temp.as_user(bea);
  c := crew_earnings_summary();
  assert c - 'days' - 'week' = (select jsonb_build_object(
      'total', sum(crew_payout + tip_amount) filter (where status = 'completed'),
      'clean', sum(crew_payout - travel_fee_cleaner) filter (where status = 'completed'),
      'travel', sum(travel_fee_cleaner) filter (where status = 'completed'),
      'tips', sum(tip_amount) filter (where status = 'completed'),
      'pending', sum(crew_payout) filter (where status = 'pending_review'),
      'completed_count', count(*) filter (where status = 'completed'),
      'pending_count', count(*) filter (where status = 'pending_review'))
    from jobs where crew_id = bea), c::text;
  assert (c ->> 'tips')::numeric > 0 and (c ->> 'travel')::numeric > 0 and (c ->> 'pending')::numeric > 0;
  assert jsonb_array_length(c -> 'days') = 7
     and c -> 'days' -> 6 ->> 'day' = ((now() at time zone 'America/Detroit')::date)::text
     and c -> 'days' -> 0 ->> 'day' = ((now() at time zone 'America/Detroit')::date - 6)::text, 'seven local days, today last';
  assert (c -> 'days' -> 6 ->> 'total')::numeric
         = (select sum(crew_payout + tip_amount) from jobs where crew_id = bea and status = 'completed'
            and (coalesce(approved_at, completed_at, submitted_at) at time zone 'America/Detroit')::date = (now() at time zone 'America/Detroit')::date)
     and (c -> 'days' -> 6 ->> 'total')::numeric > 0;
  assert (c ->> 'week')::numeric
         = (select coalesce(sum(crew_payout + tip_amount), 0) from jobs where crew_id = bea and status = 'completed'
            and coalesce(approved_at, completed_at, submitted_at) >= date_trunc('week', now() at time zone 'America/Detroit') at time zone 'America/Detroit')
     and (c ->> 'week')::numeric between 0.01 and (c ->> 'total')::numeric - 1, 'this week: since Monday, local time';
  perform pg_temp.as_user(remy);
  assert (crew_earnings_summary() ->> 'total')::numeric = (select sum(crew_payout + tip_amount) from jobs where crew_id = remy and status = 'completed');

  -- ---- customer_jobs_page
  perform pg_temp.as_user(cora);
  p := customer_jobs_page();
  assert array(select (x ->> 'id')::uuid from jsonb_array_elements(p -> 'rows') with ordinality t(x, o) order by o)
         = array(select id from jobs where customer_id = cora and status not in ('completed', 'cancelled') order by scheduled_window, id)
     and jsonb_array_length(p -> 'rows') > 30 and not (p ->> 'has_more')::boolean, 'current';
  assert (select bool_and(jsonb_array_length(x -> 'job_rooms') = 2 and x -> 'job_rooms' -> 0 ->> 'room_name' = 'Bath'
                          and x -> 'job_rooms' -> 1 ->> 'room_name' = 'Kitchen' and x -> 'job_rooms' -> 0 ? 'checkpoints' and not x ? 'quote')
          from jsonb_array_elements(p -> 'rows') x), 'rooms come with each clean, in order';
  foreach lim in array array[1, 3, 20, 100] loop
    got := pg_temp.walk('public.customer_jobs_page(p_group => ''past'',', lim);
    assert got = array(select id from jobs where customer_id = cora and status in ('completed', 'cancelled') order by scheduled_window desc, id desc)
       and cardinality(got) >= 10, format('past, limit %s', lim);
  end loop;
  assert (select bool_and(jsonb_array_length(x -> 'job_rooms') = 2 and x -> 'job_rooms' -> 0 ->> 'room_name' = 'Bath' and not x ? 'quote'
                          and x ->> 'sort_at' = x ->> 'scheduled_window')
          from jsonb_array_elements(customer_jobs_page('past', p_limit => 100) -> 'rows') x), 'past cleans carry their rooms too';
  perform pg_temp.as_nobody();
  update jobs set status = 'completed' where customer_id = cora and status in ('open', 'accepted');
  perform pg_temp.as_user(cora);
  p := customer_jobs_page('past');
  assert jsonb_array_length(p -> 'rows') = 20 and (p ->> 'has_more')::boolean, 'default page of 20';
  assert jsonb_array_length(customer_jobs_page('past', p_limit => null) -> 'rows') = 20, 'no limit given = 20';
  -- Every past clean in the very same window: each still exactly once.
  perform pg_temp.as_nobody();
  update jobs set scheduled_window = base - interval '30 days' where customer_id = cora and status in ('completed', 'cancelled');
  perform pg_temp.as_user(cora);
  foreach lim in array array[1, 3, 7] loop
    got := pg_temp.walk('public.customer_jobs_page(p_group => ''past'',', lim);
    assert got = array(select id from jobs where customer_id = cora and status in ('completed', 'cancelled') order by id desc) and cardinality(got) > 25,
      format('past with ties, limit %s', lim);
  end loop;
  perform pg_temp.fails('select public.customer_jobs_page(''all'')', 'Unknown list');
  perform pg_temp.as_user(otto);
  assert cardinality(pg_temp.walk('public.customer_jobs_page(p_group => ''past'',', 50)) = (select count(*) from jobs where customer_id = otto and status in ('completed', 'cancelled'));
  assert (select bool_and(x ->> 'customer_id' = otto::text and jsonb_array_length(x -> 'job_rooms') = 1) from jsonb_array_elements(customer_jobs_page() -> 'rows') x);
  perform pg_temp.as_user(remy);   -- a cleaner is nobody's customer
  assert customer_jobs_page() -> 'rows' = '[]'::jsonb and customer_jobs_page('past') -> 'rows' = '[]'::jsonb;
  perform pg_temp.as_nobody();
  perform pg_temp.fails('select public.customer_jobs_page()', 'Sign in first');
  perform pg_temp.fails('select public.crew_jobs_page()', 'Only crews can list their jobs');
end $$;

-- ---------------------------------------------------------------------------
-- 6. Demo only: the simulated cast
-- ---------------------------------------------------------------------------
do $$
declare
  demo_owner uuid := '66666666-6666-4666-8666-666666666666'; demo_cust uuid := '11111111-1111-4111-8111-111111111111';
  cora uuid := 'c9000000-0000-4000-8000-000000000001';
  i integer; v_id uuid; cast_ jsonb; ids uuid[] := '{}';
  w timestamptz := date_trunc('hour', now()) + interval '2 days';
begin
  -- Not a demo account: refused. A demo account without the simulator: nothing to show.
  perform pg_temp.as_user(cora);
  perform pg_temp.fails('select public.demo_cast()', 'Demo accounts only');
  perform pg_temp.as_nobody();
  perform pg_temp.fails('select public.demo_cast()', 'Demo accounts only');
  perform pg_temp.as_user(demo_owner);
  assert to_regclass('sim.people') is null, 'this suite expects a database without the simulator';
  assert demo_cast() = '[]'::jsonb, 'no simulator, no cast';

  -- A stand-in for what supabase/sim creates: the schema and accounts sim+NNN@clearsweep.demo.
  perform pg_temp.as_nobody();
  for i in 1..20 loop
    v_id := ('5e000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid; ids := ids || v_id;
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data, encrypted_password)
    values (v_id, format('sim+%s@clearsweep.demo', lpad((case when i <= 6 then 900 + i else i end)::text, 3, '0')), now(),
            jsonb_build_object('full_name', 'Sim Person ' || i), extensions.crypt(gen_random_uuid()::text, extensions.gen_salt('bf', 4)));
  end loop;
  -- 1..6 cleaners (6 switched off), 7..20 customers.
  update profiles set role = 'crew', crew_active = (id <> ids[6]) where id = any (ids[1:6]);
  update profiles set subscription_plan = 'plus', subscription_status = 'active' where id in (ids[7], ids[8], ids[9]);
  -- Cleaner 1: 5 done; 2: 3 done; 3: 2 done; 4: 1 done + one in progress; 5: nothing yet; 6 (off): 9 done.
  perform pg_temp.mkjob(ids[10], ids[1], 'completed', w - make_interval(days => g), null) from generate_series(1, 5) g;
  perform pg_temp.mkjob(ids[10], ids[2], 'completed', w - make_interval(days => g), null) from generate_series(1, 3) g;
  perform pg_temp.mkjob(ids[11], ids[3], 'completed', w - make_interval(days => g), null) from generate_series(1, 2) g;
  perform pg_temp.mkjob(ids[11], ids[4], 'completed', w - interval '9 days', null);
  perform pg_temp.mkjob(ids[12], ids[4], 'in_progress', now() - interval '1 hour', null);
  perform pg_temp.mkjob(ids[11], ids[6], 'completed', w - make_interval(days => g), null) from generate_series(1, 9) g;
  perform pg_temp.mkjob(ids[13], ids[1], 'touch_up', w - interval '1 day', null);
  perform pg_temp.mkjob(ids[14], ids[1], 'pending_review', w - interval '1 day', null);
  perform pg_temp.mkjob(ids[15], ids[1], 'scope_adjustment_pending', w - interval '1 hour', null);
  perform pg_temp.mkjob(ids[7], ids[2], 'completed', w - make_interval(days => 7 * g), null) from generate_series(1, 4) g;
  perform pg_temp.mkjob(ids[7], ids[2], 'accepted', w + interval '5 days', null);
  perform pg_temp.mkjob(ids[8], ids[2], 'completed', w - interval '20 days', null);
  perform pg_temp.mkjob(ids[16], null, 'open', w + interval '3 days', null);
  perform pg_temp.mkjob(ids[17], null, 'cancelled', w - interval '3 days', null);
  insert into job_reviews (job_id, customer_id, crew_id, rating)
  select id, customer_id, crew_id, 5 from jobs where crew_id = ids[1] and status = 'completed' limit 2;
  -- A demo seat that merely looks busy is not part of the cast.
  perform pg_temp.mkjob(demo_cust, ids[1], 'completed', w - interval '30 days', null);

  -- Accounts alone are not enough: without the simulator's schema there is no cast.
  perform pg_temp.as_user(demo_owner);
  assert demo_cast() = '[]'::jsonb, 'simulated accounts but no simulator: nothing';
  perform pg_temp.as_nobody();
  create schema sim;
  create table sim.people (uid uuid primary key);
  insert into sim.people select unnest(ids);
  perform pg_temp.as_user(demo_owner);
  cast_ := demo_cast();
  assert jsonb_array_length(cast_) = 12, format('twelve people, got %s: %s', jsonb_array_length(cast_), cast_);
  -- With the walk-through gone, the regular customer takes the free place.
  perform pg_temp.as_nobody();
  update jobs set status = 'completed' where customer_id = ids[14];
  perform pg_temp.as_user(demo_owner);
  assert (select array_agg(x ->> 'tag' order by o) from jsonb_array_elements(demo_cast()) with ordinality t(x, o))
         = array['busiest_cleaner', 'busiest_cleaner', 'busiest_cleaner', 'cleaner_today', 'new_cleaner', 'touch_up',
                 'scope_change', 'plan_member', 'plan_member', 'upcoming', 'cancelled', 'regular'], demo_cast()::text;
  assert demo_cast() -> 11 ->> 'id' = ids[11]::text and demo_cast() -> 11 ->> 'description' = 'Customer · 12 cleans', demo_cast() -> 11 ->> 'description';
  perform pg_temp.as_nobody();
  update jobs set status = 'pending_review' where customer_id = ids[14];
  perform pg_temp.as_user(demo_owner);
  assert (select count(distinct x ->> 'id') = 12 and bool_and(x ->> 'email' ~ '^sim\+[0-9]{3}@clearsweep\.demo$'
                 and x ?& array['id', 'email', 'name', 'role', 'tag', 'description', 'signin_ready']
                 and (x ->> 'id')::uuid = any (ids) and x ->> 'name' like 'Sim Person %' and not (x ->> 'signin_ready')::boolean)
          from jsonb_array_elements(cast_) x), cast_::text;
  assert (select array_agg(x ->> 'tag' order by o) from jsonb_array_elements(cast_) with ordinality t(x, o))
         = array['busiest_cleaner', 'busiest_cleaner', 'busiest_cleaner', 'cleaner_today', 'new_cleaner', 'touch_up', 'review_waiting',
                 'scope_change', 'plan_member', 'plan_member', 'upcoming', 'cancelled'], cast_::text;
  assert (select array_agg((x ->> 'id')::uuid order by o) from jsonb_array_elements(cast_) with ordinality t(x, o))
         = array[ids[2], ids[1], ids[3], ids[4], ids[5], ids[13], ids[14], ids[15], ids[7], ids[8], ids[16], ids[17]], cast_::text;
  assert not exists (select 1 from jsonb_array_elements(cast_) x where x ->> 'tag' = 'regular'), 'never more than twelve: the last kind gives way';
  assert (select bool_and((x ->> 'role' = 'crew') = (o <= 5)) from jsonb_array_elements(cast_) with ordinality t(x, o)), 'cleaners first';
  assert not exists (select 1 from jsonb_array_elements(cast_) x where (x ->> 'id')::uuid = ids[6]), 'a switched-off cleaner is not offered';
  assert cast_ -> 0 ->> 'description' = 'Cleaner · 8 cleans done · 1 on the calendar', cast_ -> 0 ->> 'description';
  assert cast_ -> 1 ->> 'description' = 'Cleaner · 6 cleans done · 0 on the calendar · working today · 5.0★', cast_ -> 1 ->> 'description';
  assert cast_ -> 4 ->> 'description' = 'Cleaner · 0 cleans done · 0 on the calendar', cast_ -> 4 ->> 'description';
  assert cast_ -> 3 ->> 'description' = 'Cleaner · 1 clean done · 0 on the calendar · working today', cast_ -> 3 ->> 'description';
  assert cast_ -> 5 ->> 'description' = 'Customer · 1 clean · a touch-up in progress', cast_ -> 5 ->> 'description';
  assert cast_ -> 8 ->> 'description' = 'Plus plan member · 5 cleans · 1 coming up', cast_ -> 8 ->> 'description';
  assert cast_ -> 11 ->> 'description' = 'Customer · 0 cleans · 1 cancelled', cast_ -> 11 ->> 'description';
  -- signin_ready follows the account's password (sim.enable_signin() sets the demo one) and a ban.
  perform pg_temp.as_nobody();
  update auth.users set encrypted_password = extensions.crypt('clearsweep-demo', extensions.gen_salt('bf', 4)) where id in (ids[1], ids[7], ids[2]);
  update auth.users set banned_until = 'infinity' where id = ids[2];
  perform pg_temp.as_user(ids[13]);   -- a simulated person can open the picker too
  cast_ := demo_cast();
  assert (select array_agg((x ->> 'id')::uuid order by o) from jsonb_array_elements(cast_) with ordinality t(x, o) where (x ->> 'signin_ready')::boolean)
         = array[ids[1], ids[7]], 'signin_ready';
  assert jsonb_array_length(cast_) = 12;
  -- Privileges: signed-in only.
  assert has_function_privilege('authenticated', 'public.demo_cast()', 'execute') and not has_function_privilege('anon', 'public.demo_cast()', 'execute');

  -- Going live locks every demo address that is left, the simulated ones included, and the cast is gone.
  perform pg_temp.as_nobody();
  insert into auth.users (id, email, email_confirmed_at) values ('c9000000-0000-4000-8000-0000000000aa', 'real-owner81@example.invalid', now());
  perform public.go_live('real-owner81@example.invalid');
  assert (select count(*) = 20 and bool_and(banned_until = 'infinity' and encrypted_password <> extensions.crypt('clearsweep-demo', encrypted_password))
          from auth.users where email like 'sim+%@clearsweep.demo'), 'go_live locks the simulated accounts';
  assert not exists (select 1 from auth.users where email like '%@clearsweep.demo' and (banned_until is null or banned_until < 'infinity')), 'no demo address can sign in on a live site';
  perform pg_temp.as_user(ids[13]);
  perform pg_temp.fails('select public.demo_cast()', 'Not available on a live site');
  perform pg_temp.as_nobody();
end $$;

-- ---------------------------------------------------------------------------
-- 7. Privileges of everything this migration adds or replaces
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'public.owner_jobs_page(text,text,date,date,timestamptz,uuid,integer)', 'public.owner_jobs_counts(text,date,date)',
    'public.crew_jobs_page(text,timestamptz,uuid,integer)', 'public.crew_earnings_summary()',
    'public.customer_jobs_page(text,timestamptz,uuid,integer)', 'public.crew_busy(uuid)', 'public.demo_cast()',
    'public.accept_job(uuid)', 'public.assign_job(uuid,uuid)', 'public.reschedule_job(uuid,timestamptz,timestamptz)',
    'public.report_no_show(uuid,text)', 'public.submit_job(uuid)', 'public.respond_scope_adjustment(uuid,boolean)']
  loop
    assert has_function_privilege('authenticated', f, 'execute'), f || ' is for signed-in users';
    assert not has_function_privilege('anon', f, 'execute'), f || ' is not for visitors';
    assert (select prosecdef and proconfig @> array['search_path=public'] from pg_proc where oid = f::regprocedure), f || ' definer + search_path';
  end loop;
  foreach f in array array[
    'private.job_pay_pct(public.jobs)', 'private.lock_crew_schedule(uuid)', 'private.crew_window_conflict(uuid,uuid,timestamptz,timestamptz)',
    'private.room_list(text[])', 'private.job_status_filter(text)', 'private.search_pattern(text)', 'private.job_json(public.jobs)',
    'public.go_live(text)']
  loop
    assert not has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute'), f || ' is internal';
  end loop;
  assert has_function_privilege('service_role', 'public.go_live(text)', 'execute');
  assert (select count(*) = 4 from pg_indexes where schemaname = 'public' and indexname in
          ('jobs_crew_window_idx', 'jobs_window_idx', 'jobs_status_window_idx', 'jobs_customer_window_idx'));
end $$;

rollback;
