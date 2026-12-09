-- 1.7.0 (migration 20261209000028): owner access needs the authenticator code once the owner turns
-- two-step sign-in on. Run against a migrated, disposable *demo* database with psql -v ON_ERROR_STOP=1.
-- Rolls back.
begin;

create function pg_temp.as_user(uid uuid, aal text) returns void language sql as $$
  select set_config('request.jwt.claims',
    jsonb_build_object('sub', uid, 'role', 'authenticated', 'aal', aal)::text, true);
$$;

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('c1700000-0000-4000-8000-000000000001', 'boss17@example.invalid', now(), '{"full_name":"Olive Owner"}'),
  ('c1700000-0000-4000-8000-000000000002', 'cust17@example.invalid', now(), '{"full_name":"Cora Customer"}');
update profiles set role = 'owner' where id = 'c1700000-0000-4000-8000-000000000001';

do $$
begin
  -- 1. No authenticator yet: the password session is enough (unchanged behavior).
  perform pg_temp.as_user('c1700000-0000-4000-8000-000000000001', 'aal1');
  if not public.is_owner() then raise exception 'test 1: owner without a factor lost access'; end if;

  -- 2. An unverified (half-finished) setup changes nothing.
  insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
  values (gen_random_uuid(), 'c1700000-0000-4000-8000-000000000001', 'half', 'totp', 'unverified', now(), now());
  if not public.is_owner() then raise exception 'test 2: an unverified factor locked the owner out'; end if;

  -- 3. With a verified authenticator, a password-only session is refused...
  insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
  values (gen_random_uuid(), 'c1700000-0000-4000-8000-000000000001', 'phone', 'totp', 'verified', now(), now());
  if public.is_owner() then raise exception 'test 3: aal1 session still counts as owner'; end if;
  perform pg_temp.as_user('c1700000-0000-4000-8000-000000000001', null);
  if public.is_owner() then raise exception 'test 3: a session without aal counts as owner'; end if;

  -- 4. ...and the session that passed the code is let in.
  perform pg_temp.as_user('c1700000-0000-4000-8000-000000000001', 'aal2');
  if not public.is_owner() then raise exception 'test 4: aal2 session refused'; end if;

  -- 5. A customer is never an owner, whatever their session level.
  perform pg_temp.as_user('c1700000-0000-4000-8000-000000000002', 'aal2');
  if public.is_owner() then raise exception 'test 5: customer counted as owner'; end if;

  -- 6. Anonymous visitors can't call it.
  if has_function_privilege('anon', 'public.is_owner()', 'execute') then
    raise exception 'test 6: anon can execute is_owner';
  end if;
end $$;

rollback;
