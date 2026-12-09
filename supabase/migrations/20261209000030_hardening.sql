-- 1.9.0: hardening and housekeeping (audit fixes 9 and 12).
--   1. crew_invite_info: anyone holding an invite link used to see the invitee's full name and full
--      email address. Now a signed-out visitor sees only the first name and a hint of the address
--      (j•••@example.com). A signed-in visitor also learns whether their own account is the invited
--      one, and sees the full address only when it is theirs.
--   2. Shared address-lookup limits: the daily caps on /api/geocode were counted in each server's
--      memory, so they reset on every cold start. They are now counted here, shared by all servers.
--   3. Indexes: cover the two foreign keys the Supabase advisor flagged, and drop one of two
--      identical indexes on notifications.
--
-- Deploy order: merge the 1.9.0 app first, then apply this migration. The 1.9.0 app reads both the
-- old and the new invite answer; the 1.8.0 app does not understand the new one.

-- ---------------------------------------------------------------------------
-- 1. Invite lookup
-- ---------------------------------------------------------------------------
create or replace function public.invite_email_hint(p_email text) returns text
language sql immutable set search_path = public, pg_temp as $$
  select case
    when p_email is null or position('@' in p_email) < 2 then null
    else left(p_email, 1) || '•••@' || split_part(p_email, '@', 2)
  end;
$$;
revoke all on function public.invite_email_hint(text) from public, anon, authenticated;

-- An unknown, revoked, expired or used token all give the same answer: {valid: false, ...nulls}.
create or replace function public.crew_invite_info(p_token uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with inv as (
    select i.email, i.full_name
    from crew_invites i
    where i.token = p_token and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
  ), me as (
    select lower(u.email) as email from auth.users u where u.id = auth.uid()
  ), joined as (
    select inv.email, inv.full_name,
           case when auth.uid() is null then null else coalesce((select me.email from me) = inv.email, false) end as matches
    from (select 1) one left join inv on true
  )
  select jsonb_build_object(
    'valid', j.email is not null,
    'first_name', nullif(split_part(btrim(coalesce(j.full_name, '')), ' ', 1), ''),
    'email_hint', public.invite_email_hint(j.email),
    'email_matches', case when j.email is null then null else j.matches end,
    'email', case when j.matches then j.email end
  )
  from joined j;
$$;
revoke all on function public.crew_invite_info(uuid) from public;
grant execute on function public.crew_invite_info(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Shared rate limits (fixed windows)
-- ---------------------------------------------------------------------------
create table if not exists private.rate_hits (
  key text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  expires_at timestamptz not null,
  primary key (key, window_start)
);
create index if not exists rate_hits_expires_idx on private.rate_hits (expires_at);
revoke all on table private.rate_hits from public, anon, authenticated;

-- Records one hit for p_key and returns 0 when allowed, otherwise the seconds until the window
-- resets. Service role only (the app's API routes); p_key is chosen by the server, never the visitor.
create or replace function public.take_rate_hit(p_key text, p_limit integer, p_window_seconds integer)
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_start timestamptz;
  v_hits integer;
begin
  if p_key is null or length(p_key) > 200 or p_limit < 1 or p_window_seconds < 1 then
    raise exception 'Bad rate limit request';
  end if;
  v_start := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  insert into private.rate_hits as r (key, window_start, hits, expires_at)
  values (p_key, v_start, 1, v_start + make_interval(secs => p_window_seconds))
  on conflict (key, window_start) do update set hits = r.hits + 1
  returning hits into v_hits;
  if v_hits <= p_limit then return 0; end if;
  return greatest(1, ceil(extract(epoch from (v_start + make_interval(secs => p_window_seconds) - now())))::integer);
end $$;
revoke all on function public.take_rate_hit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.take_rate_hit(text, integer, integer) to service_role;

-- Old windows are dropped once a day.
select cron.unschedule(jobid) from cron.job where jobname = 'clearsweep-rate-hits-cleanup';
select cron.schedule('clearsweep-rate-hits-cleanup', '15 4 * * *',
  $$delete from private.rate_hits where expires_at < now() - interval '1 hour'$$);

-- ---------------------------------------------------------------------------
-- 3. Indexes
-- ---------------------------------------------------------------------------
create index if not exists audit_logs_actor_idx on public.audit_logs (actor_id);
create index if not exists crew_payouts_created_by_idx on public.crew_payouts (created_by);
-- notifications_claimable_idx and notifications_undelivered_idx are the same index; keep one.
-- Only drop when both exist: the live database never got notifications_claimable_idx, and there
-- notifications_undelivered_idx is the only index the notification queue uses.
do $$ begin
  if to_regclass('public.notifications_claimable_idx') is not null
     and to_regclass('public.notifications_undelivered_idx') is not null then
    drop index public.notifications_undelivered_idx;
  end if;
end $$;
