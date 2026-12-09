-- 1.9.0 (migration 20261209000030): trimmed invite lookup, shared rate limits, indexes.
-- Run against a migrated, disposable *demo* database with psql -v ON_ERROR_STOP=1. Rolls back.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims',
    case when uid is null then '' else jsonb_build_object('sub', uid, 'role', 'authenticated')::text end, true);
$$;

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('c3000000-0000-4000-8000-000000000001', 'pat30@example.invalid', now(), '{"full_name":"Pat Invitee"}'),
  ('c3000000-0000-4000-8000-000000000002', 'sam30@example.invalid', now(), '{"full_name":"Sam Other"}');
insert into crew_invites (email, full_name, token) values
  ('pat30@example.invalid', 'Pat Q Invitee', 'c3000000-0000-4000-8000-0000000000aa');

do $$
declare r jsonb; w integer;
begin
  -- 1. Signed out: first name and a hint only, never the address or the full name.
  perform pg_temp.as_user(null);
  r := public.crew_invite_info('c3000000-0000-4000-8000-0000000000aa');
  if (r ->> 'valid')::boolean is not true then raise exception 'test 1: valid invite reads as invalid: %', r; end if;
  if r ->> 'first_name' <> 'Pat' then raise exception 'test 1: first name %', r; end if;
  if r ->> 'email_hint' <> 'p•••@example.invalid' then raise exception 'test 1: hint %', r; end if;
  if r ->> 'email' is not null or r ? 'full_name' then raise exception 'test 1: leaks the address or full name: %', r; end if;
  if r -> 'email_matches' <> 'null'::jsonb then raise exception 'test 1: signed-out match should be null: %', r; end if;

  -- 2. Signed in as someone else: told it doesn't match, still no address.
  perform pg_temp.as_user('c3000000-0000-4000-8000-000000000002');
  r := public.crew_invite_info('c3000000-0000-4000-8000-0000000000aa');
  if (r ->> 'email_matches')::boolean is not false or r ->> 'email' is not null then raise exception 'test 2: %', r; end if;

  -- 3. Signed in as the invitee: matches, and sees their own address.
  perform pg_temp.as_user('c3000000-0000-4000-8000-000000000001');
  r := public.crew_invite_info('c3000000-0000-4000-8000-0000000000aa');
  if (r ->> 'email_matches')::boolean is not true or r ->> 'email' <> 'pat30@example.invalid' then raise exception 'test 3: %', r; end if;

  -- 4. Unknown token: the same empty answer for everyone.
  r := public.crew_invite_info(gen_random_uuid());
  if (r ->> 'valid')::boolean or r ->> 'email' is not null or r ->> 'email_hint' is not null or r -> 'email_matches' <> 'null'::jsonb then
    raise exception 'test 4: %', r;
  end if;

  -- 5. Grants: anon may look an invite up; only the service role may count rate-limit hits.
  if not has_function_privilege('anon', 'public.crew_invite_info(uuid)', 'execute') then raise exception 'test 5: anon lost the invite lookup'; end if;
  if has_function_privilege('anon', 'public.take_rate_hit(text,integer,integer)', 'execute')
     or has_function_privilege('authenticated', 'public.take_rate_hit(text,integer,integer)', 'execute') then
    raise exception 'test 5: visitors can call take_rate_hit';
  end if;
  if has_table_privilege('authenticated', 'private.rate_hits', 'select') then raise exception 'test 5: rate_hits readable'; end if;

  -- 6. Rate limit: 3 allowed in the window, the 4th waits, another key is separate.
  for i in 1..3 loop
    w := public.take_rate_hit('test30:user', 3, 3600);
    if w <> 0 then raise exception 'test 6: hit % refused (%)', i, w; end if;
  end loop;
  w := public.take_rate_hit('test30:user', 3, 3600);
  if w < 1 or w > 3600 then raise exception 'test 6: 4th hit gave %', w; end if;
  if public.take_rate_hit('test30:other', 3, 3600) <> 0 then raise exception 'test 6: keys share a counter'; end if;

  -- 7. Indexes: both foreign keys covered, one notifications duplicate left.
  if to_regclass('public.audit_logs_actor_idx') is null or to_regclass('public.crew_payouts_created_by_idx') is null then
    raise exception 'test 7: foreign key index missing';
  end if;
  if to_regclass('public.notifications_undelivered_idx') is not null or to_regclass('public.notifications_claimable_idx') is null then
    raise exception 'test 7: notifications duplicate not resolved';
  end if;
  if not exists (select 1 from cron.job where jobname = 'clearsweep-rate-hits-cleanup') then raise exception 'test 7: cleanup job missing'; end if;
end $$;

rollback;
