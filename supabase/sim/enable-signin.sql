-- For a demo database whose simulated history was created before 0.8.1 (so its schema `sim` has
-- no enable_signin() yet and install.sql cannot be re-run without a teardown). Run this file
-- once, then:   select sim.enable_signin();
-- The function is the one in install.sql, word for word (tests/local.sh compares them).

-- One-off for a database that was populated before the demo's "view as" picker existed: gives
-- every simulated account the demo seats' password (or the one passed), and makes accounts the
-- simulation creates later use it too. Demo databases only (sim.guard()); public.go_live()
-- locks every @clearsweep.demo account, these included.
create or replace function sim.enable_signin(password text default 'clearsweep-demo') returns jsonb language plpgsql as $$
declare v_hash text; n integer;
begin
  perform sim.guard();
  if password is null or char_length(password) < 8 then raise exception 'sim: the password needs at least 8 characters'; end if;
  if not exists (select 1 from sim.cfg where id = 1) then raise exception 'sim: no simulation is set up'; end if;
  v_hash := extensions.crypt(password, extensions.gen_salt('bf'));
  update auth.users u set encrypted_password = v_hash
  where u.id in (select uid from sim.people) and u.email ~ '^sim\+[0-9]+@clearsweep\.demo$';
  get diagnostics n = row_count;
  update sim.cfg set pwd_hash = v_hash where id = 1;
  return jsonb_build_object('accounts', n, 'sign_in_with', 'the demo password, like the demo seats',
    'undo', 'select sim.enable_signin(gen_random_uuid()::text);');
end $$;
