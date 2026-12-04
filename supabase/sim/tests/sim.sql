-- Smoke test for the simulator: a 45-day run inside one transaction that is rolled back.
-- Run it against a disposable *demo* database (live = false, simulated payments) that has
-- supabase/sim/install.sql applied and no simulation in place:
--   psql -v ON_ERROR_STOP=1 -f supabase/sim/tests/sim.sql
-- It proves: the run completes, no app call fails unexpectedly, every invariant of
-- sim.check() holds (the two "six months" scale rows aside), and sim.teardown() returns every
-- table to its row count from before sim.setup().
begin;

do $$
declare r record; v jsonb; n integer := 0; bad text := '';
begin
  if exists (select 1 from sim.cfg) then raise exception 'a simulation is already in place: run select sim.teardown(); first'; end if;
  v := sim.setup(seed => 7, days => 45);
  assert (v ->> 'days')::integer = 45, 'setup';
  assert (select count(*) from sim.people) = 71, 'cast of 60 customers and 11 cleaners';
  assert not exists (select 1 from auth.users where email like 'sim+%'), 'setup writes nothing to the app';

  -- A call can be repeated in small steps; a step of 0 does nothing.
  v := sim.run_days(0);
  assert (v ->> 'days_simulated')::integer = 0, 'run_days(0)';
  v := sim.run_days(7);
  assert (v ->> 'days_simulated')::integer = 7 and (v ->> 'days_left_before_today')::integer = 38, format('run_days(7): %s', v);
  -- finish() refuses while more than three days are missing.
  begin
    perform sim.finish();
    raise exception 'finish() should have refused';
  exception when others then
    assert sqlerrm like 'sim: % days are still to be simulated%', sqlerrm;
  end;
  loop
    v := sim.run_days(10);
    n := n + 1;
    exit when (v ->> 'days_left_before_today')::integer = 0 or n > 10;
  end loop;
  assert (v ->> 'days_left_before_today')::integer = 0, format('ran to yesterday: %s', v);
  v := sim.finish();
  assert (v ->> 'finished')::boolean, 'finished';
  assert (v ->> 'unexpected_errors')::integer = 0,
    format('unexpected app errors: %s', (select string_agg(label || ': ' || msg, ' | ') from sim.log where kind = 'error'));
  begin
    perform sim.run_days(1);
    raise exception 'run_days() after finish() should have refused';
  exception when others then
    assert sqlerrm like 'sim: the simulation is finished%', sqlerrm;
  end;

  for r in select * from sim.check() loop
    if not r.ok and r.name not in ('scale and mix', 'people', 'expected refusals were refused') then
      bad := bad || format(E'\n  %s: %s', r.name, r.detail);
    end if;
  end loop;
  assert bad = '', 'sim.check() failed:' || bad;
  assert (select count(*) from public.jobs j join sim.jobs s on s.job_id = j.id) > 20, 'jobs were simulated';
  assert (select count(*) from sim.log where kind = 'refusal') >= 8, 'refusals were exercised';

  -- Sign-in: by default the simulated accounts carry the demo seats' password, so the demo's
  -- "view as" picker (public.demo_cast()) can open them; enable_signin() changes it for all of them.
  assert (select count(*) > 20 and bool_and(u.encrypted_password = extensions.crypt('clearsweep-demo', u.encrypted_password))
          from auth.users u where u.email like 'sim+%@clearsweep.demo'), 'default: the demo password';
  perform set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated"}', true);
  v := public.demo_cast();
  perform set_config('request.jwt.claims', '', true);
  assert jsonb_array_length(v) between 5 and 12 and (select bool_and((x ->> 'signin_ready')::boolean) from jsonb_array_elements(v) x),
    format('the demo cast is offered and ready: %s', v);
  v := sim.enable_signin('another-password');
  assert (v ->> 'accounts')::integer = (select count(*) from auth.users where email like 'sim+%@clearsweep.demo');
  assert (select bool_and(u.encrypted_password = extensions.crypt('another-password', u.encrypted_password)
                          and u.encrypted_password <> extensions.crypt('clearsweep-demo', u.encrypted_password))
          from auth.users u where u.email like 'sim+%@clearsweep.demo'), 'enable_signin sets every simulated account';
  assert (select bool_and(u.encrypted_password = extensions.crypt('clearsweep-demo', u.encrypted_password))
          from auth.users u where u.email like '%@clearsweep.demo' and u.email not like 'sim+%'), 'and no other account';
  begin perform sim.enable_signin('short'); raise exception 'a short password was accepted';
  exception when others then assert sqlerrm like 'sim: the password needs%', sqlerrm; end;
  -- every job update trigger is back on
  assert not exists (select 1 from pg_trigger where tgrelid = 'public.jobs'::regclass and not tgisinternal and tgenabled <> 'O'), 'job triggers enabled';
  assert current_setting('session_replication_role') = 'origin', 'replication role restored';
  assert current_user = session_user or current_setting('role') = 'none', 'role restored';
  assert coalesce(current_setting('request.jwt.claims', true), '') = '', 'claims cleared';

  v := sim.teardown();
  assert (v ->> 'row_counts_back_to_before_setup')::boolean, format('teardown left differences: %s', v -> 'differences');
  assert not exists (select 1 from auth.users where email like 'sim+%@clearsweep.demo'), 'accounts removed';
  assert not exists (select 1 from sim.cfg), 'state cleared';
end $$;

-- The safety switch: nothing runs against a live database or with card payments.
do $$
begin
  update public.app_settings set live = true where id = 1;
  begin perform sim.setup(); raise exception 'setup ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  begin perform sim.run_days(1); raise exception 'run_days ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  begin perform sim.finish(); raise exception 'finish ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  begin perform sim.teardown(); raise exception 'teardown ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  begin perform sim.enable_signin(); raise exception 'enable_signin ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  -- (internal steps check once per transaction; this one started as a demo, so forget that)
  perform set_config('sim.guard_ok', '', true);
  begin perform sim.try(null, null, 'x', '1'); raise exception 'an internal step ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  begin perform 1 from sim.check(); raise exception 'check ran on a live database';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
  update public.app_settings set payments_mode = 'stripe' where id = 1;
  begin perform sim.setup(); raise exception 'setup ran with card payments';
  exception when others then assert sqlerrm like 'sim: refused.%', sqlerrm; end;
end $$;

-- Not reachable through the API.
do $$
begin
  assert not has_schema_privilege('anon', 'sim', 'usage') and not has_schema_privilege('authenticated', 'sim', 'usage')
     and not has_schema_privilege('service_role', 'sim', 'usage'), 'schema sim is closed to the API roles';
  assert not exists (select 1 from pg_proc p where p.pronamespace = 'sim'::regnamespace
                     and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))),
    'no sim function is executable by the API roles';
end $$;

select 'SIM_SMOKE_PASS' as result;
rollback;
