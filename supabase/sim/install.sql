-- ===== install.sql part 1 of 8 =====
-- ClearSweep "six months of real use" simulator.
-- Installs schema `sim` (never exposed by the API). See supabase/sim/README.md.
-- Safe to re-run: it drops and recreates the schema. It refuses to drop a schema that still
-- holds simulated data (run `select sim.teardown();` first).

do $$
begin
  if to_regclass('sim.people') is not null then
    if exists (select 1 from sim.people where created) then
      raise exception 'sim: simulated data is still in place. Run select sim.teardown(); before reinstalling.';
    end if;
  end if;
end $$;

drop schema if exists sim cascade;
create schema sim;
revoke all on schema sim from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema sim from %I', r);
    end if;
  end loop;
end $$;
alter default privileges in schema sim revoke execute on functions from public;

-- ---------------------------------------------------------------------------------------------
-- State
-- ---------------------------------------------------------------------------------------------
create table sim.cfg (
  id integer primary key default 1 check (id = 1),
  seed integer not null,
  start_date date not null,          -- true calendar date of simulated day 0
  day integer not null default 0,    -- index of the next day to simulate
  frame_date date not null,          -- real Detroit date the live frame is anchored on (see README)
  owner uuid not null,
  pwd_hash text not null,
  use_roles boolean not null default true,
  trig_mode text not null default 'replica',   -- how update triggers on jobs are silenced while ageing
  orig_rate_card jsonb not null,
  sim_rate_card jsonb,
  orig_require_vetting boolean not null,
  hub2 uuid,
  job_seq integer not null default 0,
  gate_tries integer not null default 0,
  finished boolean not null default false,
  finished_at timestamptz,
  baseline jsonb                      -- row counts of the app tables just before setup
);

create table sim.people (
  uid uuid primary key,
  kind text not null check (kind in ('customer', 'crew')),
  n integer not null,
  email text not null unique,
  full_name text not null,
  phone text,
  join_day integer not null,
  town text, address text, lat double precision, lng double precision,
  sqft integer, beds integer, baths numeric(3,1), flooring text[], cond text,
  plan text,                 -- plan chosen with the baseline clean (members only)
  wd smallint,               -- preferred visit weekday in TRUE calendar terms (0 = Sunday)
  win text,
  every_days integer,        -- personal rhythm for booking again
  area text not null default 'local',   -- local | fee | outside
  role_note text,            -- crew: 'regular' | 'expires' | 'pending'
  created boolean not null default false,
  joined boolean not null default false,   -- crew: invite accepted
  paused boolean not null default false,
  invite_id uuid, invite_token uuid,
  unique (kind, n)
);

create table sim.jobs (
  job_id uuid primary key,
  seq integer not null unique,
  cust uuid not null,
  kind text not null,
  auto boolean not null default false,
  outcome text not null default 'ok',
  touchup boolean not null default false,
  scope boolean not null default false,
  scope_ok boolean not null default true,
  review_class text not null default 'same_day',
  handback boolean not null default false,
  crew uuid,
  excl uuid[] not null default '{}',
  rescued integer not null default 0,
  t_start timestamptz,       -- true time work started
  t_end timestamptz,         -- true time work was (last) submitted
  last_t timestamptz not null,   -- true time of the simulator's last action on the job
  done boolean not null default false,
  frozen boolean not null default false,  -- finished long enough ago: already carries its true dates
  linger boolean not null default false   -- last day only: still being cleaned when finish() runs
);
create index on sim.jobs (cust);
create index on sim.jobs (crew);

create table sim.events (
  id bigserial primary key,
  at timestamptz not null,   -- TRUE time
  kind text not null,
  job_id uuid,
  uid uuid,
  data jsonb not null default '{}'
);
create index on sim.events (at, id);
create index on sim.events (job_id);

create table sim.log (
  kind text not null,        -- refusal (expected) | error (unexpected: a finding) | observation | note
  label text not null,
  sqlstate text not null default '',
  msg text not null default '',
  n integer not null default 1,
  first_day integer, last_day integer,
  sample text,
  primary key (kind, label, sqlstate, msg)
);

create table sim.registry (tbl text not null, id text not null, primary key (tbl, id));
create table sim.timing (id bigserial primary key, call text, days integer, first_day integer, ms numeric, at timestamptz default clock_timestamp());

-- ---------------------------------------------------------------------------------------------
-- Guard, randomness, time
-- ---------------------------------------------------------------------------------------------
create function sim.guard() returns void language plpgsql as $$
declare s record;
begin
  if to_regclass('public.app_settings') is null then raise exception 'sim: this is not a ClearSweep database'; end if;
  select live, payments_mode into s from public.app_settings where id = 1;
  if not found or s.live is distinct from false then
    raise exception 'sim: refused. app_settings.live is not false, so this is not a demo database.';
  end if;
  if s.payments_mode is distinct from 'simulated' then
    raise exception 'sim: refused. payments_mode is %, the simulator only runs with simulated payments.', s.payments_mode;
  end if;
end $$;

-- The same check, once per transaction: every internal step that writes calls it, so no part of
-- the simulator can touch a live database even when it is called on its own.
create function sim._g() returns void language plpgsql as $$
declare v text := pg_catalog.pg_current_xact_id()::text;
begin
  if current_setting('sim.guard_ok', true) is distinct from v then
    perform sim.guard();
    perform set_config('sim.guard_ok', v, true);
  end if;
end $$;

-- Stateless, seed-keyed pseudo-randomness: the same key always gives the same number, whatever
-- order things run in and on any PostgreSQL version.
create function sim.u(p_key text) returns double precision language sql stable as $$
  select (('x' || substr(md5(current_setting('sim.seed', true) || ':' || p_key), 1, 8))::bit(32)::bigint)::double precision / 4294967296.0;
$$;
create function sim.ui(p_key text, p_lo integer, p_hi integer) returns integer language sql stable as $$
  select p_lo + floor(sim.u(p_key) * (p_hi - p_lo + 1))::integer;
$$;
create function sim.pick(p_key text, p_arr text[]) returns text language sql stable as $$
  select p_arr[1 + floor(sim.u(p_key) * cardinality(p_arr))::integer];
$$;
-- Weighted pick: p_w are relative weights, the 1-based index of the choice is returned.
create function sim.wpick(p_key text, p_w numeric[]) returns integer language plpgsql stable as $$
declare tot numeric := 0; acc numeric := 0; x numeric; i integer;
begin
  foreach x in array p_w loop tot := tot + x; end loop;
  x := sim.u(p_key) * tot;
  for i in 1 .. cardinality(p_w) loop
    acc := acc + p_w[i];
    if x < acc then return i; end if;
  end loop;
  return cardinality(p_w);
end $$;

-- Evenly spread draws for the job mix: job number p_seq, one sequence per question (p_salt), so
-- that "about 10% of jobs" comes out as about 10% whatever the seed.
create function sim.q(p_seq integer, p_salt text) returns double precision language sql stable as $$
  select x - floor(x)
  from (select p_seq * (case p_salt when 'outcome' then 0.6180339887498949 when 'touch' then 0.4142135623730951
                                    when 'scope' then 0.7320508075688772 when 'resched' then 0.2360679774997898
                                    when 'hb' then 0.6457513110645906 when 'rev' then 0.1415926535897931
                                    else 0.7182818284590452 end)::double precision
               + sim.u('q-start:' || p_salt) as x) s;
$$;

create function sim.tz() returns text language sql immutable as $$ select 'America/Detroit'::text $$;
create function sim.today() returns date language sql stable as $$ select (now() at time zone 'America/Detroit')::date $$;
-- A true moment: calendar date + time of day in Detroit.
create function sim.ts(p_date date, p_tod interval) returns timestamptz language sql immutable as $$
  select (p_date + p_tod) at time zone 'America/Detroit';
$$;
create function sim.ldate(p_ts timestamptz) returns date language sql immutable as $$
  select (p_ts at time zone 'America/Detroit')::date;
$$;
-- Shift by whole Detroit calendar days, keeping the wall-clock time (so 8:00 stays 8:00 across DST).
create function sim.shift(p_ts timestamptz, p_days integer) returns timestamptz language sql immutable as $$
  select case when p_ts is null or not isfinite(p_ts) or p_days = 0 then p_ts
              else ((p_ts at time zone 'America/Detroit') + make_interval(days => p_days)) at time zone 'America/Detroit' end;
$$;
create function sim.k() returns integer language sql stable as $$ select coalesce(nullif(current_setting('sim.k', true), ''), '0')::integer $$;
create function sim.d() returns date language sql stable as $$ select current_setting('sim.d')::date $$;
create function sim.dayno() returns integer language sql stable as $$ select coalesce(nullif(current_setting('sim.dayno', true), ''), '0')::integer $$;
create function sim.owner() returns uuid language sql stable as $$ select current_setting('sim.owner')::uuid $$;
create function sim.live(p_true timestamptz) returns timestamptz language sql stable as $$ select sim.shift(p_true, sim.k()) $$;
create function sim.tru(p_live timestamptz) returns timestamptz language sql stable as $$ select sim.shift(p_live, -sim.k()) $$;
create function sim.cap() returns timestamptz language sql stable as $$
  select nullif(current_setting('sim.cap', true), '')::timestamptz;
$$;
-- A time of day between two hours, keyed.
create function sim.tod(p_key text, p_lo numeric, p_hi numeric) returns interval language sql stable as $$
  select make_interval(secs => round((p_lo + sim.u(p_key) * (p_hi - p_lo)) * 3600));
$$;
create function sim.mins(p_key text, p_lo numeric, p_hi numeric) returns interval language sql stable as $$
  select make_interval(secs => round((p_lo + sim.u(p_key) * (p_hi - p_lo)) * 60));
$$;
-- Keeps a moment inside waking hours: anything between 22:00 and 07:00 moves to the next morning.
create function sim.awake(p_ts timestamptz, p_key text) returns timestamptz language plpgsql stable as $$
declare l timestamp := p_ts at time zone 'America/Detroit'; h numeric := extract(hour from l) + extract(minute from l) / 60.0;
begin
  if h >= 22 then return sim.ts(l::date + 1, sim.tod(p_key, 7, 9.5)); end if;
  if h < 7 then return sim.ts(l::date, sim.tod(p_key, 7, 9.5)); end if;
  return p_ts;
end $$;

create function sim.note(p_kind text, p_label text, p_state text, p_msg text, p_sample text default null) returns void
language sql as $$
  insert into sim.log as l (kind, label, sqlstate, msg, n, first_day, last_day, sample)
  values (p_kind, p_label, coalesce(p_state, ''), coalesce(left(p_msg, 300), ''), 1, sim.dayno(), sim.dayno(), left(p_sample, 600))
  on conflict (kind, label, sqlstate, msg) do update set n = l.n + 1, last_day = excluded.last_day;
$$;

create function sim.ev(p_at timestamptz, p_kind text, p_job uuid default null, p_uid uuid default null, p_data jsonb default '{}')
returns void language sql as $$
  insert into sim.events (at, kind, job_id, uid, data) values (p_at, p_kind, p_job, p_uid, coalesce(p_data, '{}'));
$$;

-- ---------------------------------------------------------------------------------------------
-- Calling the app the way the app is called
-- ---------------------------------------------------------------------------------------------
-- Runs one app call as a signed-in user: JWT claims set the way PostgREST sets them and, where
-- the database allows it, the role switched to `authenticated` (so grants and RLS apply too).
--   p_user  who is signed in (null = nobody: cron / service role)
--   p_role  'authenticated' | 'service_role' | 'anon' | null (stay as the calling role, like pg_cron)
--   p_sql   an SQL expression (its value is returned as text), or a whole statement when p_stmt
--   p_expect  null: the call must succeed. Otherwise a LIKE pattern for the refusal that is expected.
-- Returns the value as text ('' for void), or NULL when the call failed. Every failure is
-- counted in sim.log: expected ones as 'refusal', everything else as 'error'.
create function sim.try(p_user uuid, p_role text, p_label text, p_sql text, p_expect text default null, p_stmt boolean default false)
returns text language plpgsql as $$
declare
  v text; v_prev_role text := current_setting('role', true);
  v_roles boolean := coalesce(current_setting('sim.roles', true), '1') = '1';
  v_state text; v_msg text;
begin
  perform sim._g();
  begin
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else jsonb_build_object('sub', p_user, 'role', coalesce(p_role, 'authenticated'))::text end, true);
    perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true);
    perform set_config('request.jwt.claim.role', case when p_user is null then '' else coalesce(p_role, 'authenticated') end, true);
    if v_roles and p_role is not null then perform set_config('role', p_role, true); end if;
    if p_stmt then
      execute p_sql;
      v := '';
    else
      execute 'select (' || p_sql || ')::text' into v;
      v := coalesce(v, '');
    end if;
    if v_roles and p_role is not null then perform set_config('role', coalesce(nullif(v_prev_role, ''), 'none'), true); end if;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claim.role', '', true);
  exception when others then
    -- the sub-transaction rollback has already put the role and the claims back
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    if p_expect is not null and (v_msg like p_expect or v_state = p_expect) then
      perform sim.note('refusal', p_label, v_state, v_msg);
    else
      perform sim.note('error', p_label, v_state, v_msg, p_sql);
    end if;
    return null;
  end;
  if p_expect is not null then
    perform sim.note('error', p_label, 'OK', 'expected to be refused (' || p_expect || ') but it succeeded', p_sql);
  end if;
  return v;
end $$;
-- Short forms.
create function sim.as_user(p_user uuid, p_label text, p_sql text, p_expect text default null) returns text
language sql as $$ select sim.try(p_user, 'authenticated', p_label, p_sql, p_expect) $$;
create function sim.as_owner(p_label text, p_sql text, p_expect text default null) returns text
language sql as $$ select sim.try(sim.owner(), 'authenticated', p_label, p_sql, p_expect) $$;
create function sim.as_cron(p_label text, p_sql text) returns text
language sql as $$ select sim.try(null, null, p_label, p_sql, null) $$;
create function sim.as_service(p_label text, p_sql text, p_expect text default null) returns text
language sql as $$ select sim.try(null, 'service_role', p_label, p_sql, p_expect) $$;

-- ===== install.sql part 2 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- The frame: how simulated time meets now()
-- ---------------------------------------------------------------------------------------------
-- While day D is being simulated, every sim job row is stored k = (real today - D) calendar days
-- ahead of its true date, so that the app's own now()-based rules see day D as "today".
-- Everything else (rooms, photos, messages, payments, notifications, people...) is stamped with
-- its true historical time right after the call that wrote it. See README "How time works".

create function sim._frame(p_true date, p_frame date, p_dayno integer) returns void language plpgsql as $$
begin
  perform set_config('sim.d', p_true::text, true);
  perform set_config('sim.k', (p_frame - p_true)::text, true);
  perform set_config('sim.dayno', p_dayno::text, true);
end $$;

-- Silences (true) / restores (false) the UPDATE triggers on public.jobs while job rows are
-- re-dated: jobs_touch would overwrite updated_at and jobs_notify_update would announce every
-- shifted window as a reschedule.
create function sim._quiet(p_on boolean) returns void language plpgsql as $$
declare v_mode text := (select trig_mode from sim.cfg where id = 1);
begin
  perform sim._g();
  if v_mode = 'replica' then
    perform set_config('session_replication_role', case when p_on then 'replica' else 'origin' end, true);
  elsif p_on then
    alter table public.jobs disable trigger user;
  else
    alter table public.jobs enable trigger user;
  end if;
end $$;

-- Moves every live-frame value by p_days calendar days (negative = one day older). Jobs that
-- were frozen already carry their true dates and are left alone. Call inside sim._quiet().
create function sim._shift_live(p_days integer) returns void language plpgsql as $$
begin
  perform sim._g();
  update public.jobs j set
    scheduled_window = sim.shift(j.scheduled_window, p_days), scheduled_end = sim.shift(j.scheduled_end, p_days),
    created_at = sim.shift(j.created_at, p_days), accepted_at = sim.shift(j.accepted_at, p_days),
    started_at = sim.shift(j.started_at, p_days), submitted_at = sim.shift(j.submitted_at, p_days),
    approved_at = sim.shift(j.approved_at, p_days), completed_at = sim.shift(j.completed_at, p_days),
    cancelled_at = sim.shift(j.cancelled_at, p_days), auto_approve_at = sim.shift(j.auto_approve_at, p_days),
    updated_at = sim.shift(s.last_t, sim.k() + p_days)
  from sim.jobs s where s.job_id = j.id and not s.frozen;
  if p_days <> 0 then
    update public.crew_invites i set
      created_at = sim.shift(i.created_at, p_days), expires_at = sim.shift(i.expires_at, p_days),
      accepted_at = sim.shift(i.accepted_at, p_days), revoked_at = sim.shift(i.revoked_at, p_days),
      emailed_at = sim.shift(i.emailed_at, p_days)
    where i.id in (select r.id::uuid from sim.registry r where r.tbl = 'crew_invites');
    -- The preferred weekday is a calendar value too: it lives in the frame like the dates do.
    update public.profiles p set visit_weekday = ((((p.visit_weekday + p_days) % 7) + 7) % 7)::smallint
    where p.visit_weekday is not null
      and p.id in (select uid from sim.people where kind = 'customer' and created);
  end if;
end $$;

-- Finished cleans nothing looks at any more go straight to their true dates and stop being
-- re-dated every night (it keeps the nightly pass, and table bloat, small). Kept in the frame:
-- a member's baseline clean and their latest maintenance visit that the recurring-visit
-- generator will always count (generated, or completed), because the cadence is counted from them. Call inside sim._quiet().
create function sim._freeze() returns integer language plpgsql as $$
declare ids uuid[]; k integer := sim.k();
begin
  perform sim._g();
  select array_agg(s.job_id) into ids
  from sim.jobs s join public.jobs j on j.id = s.job_id
  where not s.frozen and s.done and j.status in ('completed', 'cancelled')
    and case j.booking_type
          when 'baseline_deep' then not exists (select 1 from public.profiles pr where pr.baseline_job_id = j.id and pr.subscription_status = 'active')
          when 'subscription_maintenance' then exists (
            select 1 from public.jobs j2 join sim.jobs s2 on s2.job_id = j2.id
            where j2.customer_id = j.customer_id and j2.booking_type = 'subscription_maintenance' and j2.id <> j.id
              and not s2.frozen and (j2.auto_generated or j2.status = 'completed') and j2.scheduled_window > j.scheduled_window)
          else true end;
  if ids is null then return 0; end if;
  update public.jobs j set
    scheduled_window = sim.shift(j.scheduled_window, -k), scheduled_end = sim.shift(j.scheduled_end, -k),
    created_at = sim.shift(j.created_at, -k), accepted_at = sim.shift(j.accepted_at, -k),
    started_at = sim.shift(j.started_at, -k), submitted_at = sim.shift(j.submitted_at, -k),
    approved_at = sim.shift(j.approved_at, -k), completed_at = sim.shift(j.completed_at, -k),
    cancelled_at = sim.shift(j.cancelled_at, -k), auto_approve_at = sim.shift(j.auto_approve_at, -k),
    updated_at = s.last_t
  from sim.jobs s where s.job_id = j.id and j.id = any (ids);
  update sim.jobs set frozen = true where job_id = any (ids);
  return cardinality(ids);
end $$;

-- Starts a simulator call: safety check, settings, and re-anchoring the frame when the real
-- date has moved on since the last call.
create function sim._begin() returns sim.cfg language plpgsql as $$
declare c sim.cfg; v_today date := sim.today();
begin
  perform sim.guard();
  select * into c from sim.cfg where id = 1 for update;
  if not found then raise exception 'sim: run select sim.setup(); first'; end if;
  if not exists (select 1 from public.profiles where id = c.owner and role = 'owner') then
    raise exception 'sim: the owner account the simulation was set up with is no longer the owner';
  end if;
  perform set_config('sim.seed', c.seed::text, true);
  perform set_config('sim.owner', c.owner::text, true);
  perform set_config('sim.roles', case when c.use_roles then '1' else '0' end, true);
  perform set_config('sim.cap', '', true);
  perform sim._frame(c.start_date + c.day, c.frame_date, c.day);
  if not c.finished and c.frame_date <> v_today then
    perform sim._quiet(true);
    perform sim._shift_live(v_today - c.frame_date);
    perform sim._quiet(false);
    update sim.cfg set frame_date = v_today where id = 1;
    c.frame_date := v_today;
    perform sim._frame(c.start_date + c.day, c.frame_date, c.day);
  end if;
  if not c.finished and c.frame_date > c.start_date + c.day then perform sim._adopt_reminders(); end if;
  return c;
end $$;

-- Stamps what the last app call(s) wrote for a job with the true moment p_t. "Just written"
-- means: carries now() (every app function stamps with now(), which is constant in a
-- transaction). Dates printed into notification text are put right the same way.
--   p_what   'photos': only photo rows were written (room by room work)
--   p_row    false when the call did not change the job row itself (a message, a note)
create function sim._settle(p_job uuid, p_t timestamptz, p_what text default 'all', p_row boolean default true) returns void language plpgsql as $$
declare v_w timestamptz; v_frozen boolean; v_old text; v_new text; v_live timestamptz;
begin
  perform sim._g();
  update public.job_photos set created_at = p_t where job_id = p_job and created_at = now();
  if p_what = 'photos' then return; end if;
  select j.scheduled_window, coalesce(s.frozen, false) into v_w, v_frozen
  from public.jobs j left join sim.jobs s on s.job_id = j.id where j.id = p_job;
  v_old := public.notify_when(v_w);
  v_new := case when v_frozen then v_old else public.notify_when(sim.tru(v_w)) end;
  v_live := case when v_frozen then p_t else sim.live(p_t) end;
  update public.notifications set created_at = p_t, delivered_at = p_t + interval '2 seconds',
    body = case when v_old <> v_new then replace(body, v_old, v_new) else body end
  where job_id = p_job and created_at = now();
  update public.messages set created_at = p_t where job_id = p_job and created_at = now();
  update public.job_access set updated_at = p_t where job_id = p_job and updated_at = now();
  update public.job_owner_notes set updated_at = p_t where job_id = p_job and updated_at = now();
  if not p_row then return; end if;
  update public.job_rooms set created_at = p_t where job_id = p_job and created_at = now();
  update public.payments set created_at = case when created_at = now() then p_t else created_at end, updated_at = p_t
  where job_id = p_job and (created_at = now() or updated_at = now());
  update public.scope_adjustments set created_at = case when created_at = now() then p_t else created_at end,
    responded_at = case when responded_at = now() then p_t else responded_at end
  where job_id = p_job and (created_at = now() or responded_at = now());
  update public.jobs set
    created_at = case when created_at = now() then v_live else created_at end,
    accepted_at = case when accepted_at = now() then v_live else accepted_at end,
    started_at = case when started_at = now() then v_live else started_at end,
    submitted_at = case when submitted_at = now() then v_live else submitted_at end,
    approved_at = case when approved_at = now() then v_live else approved_at end,
    completed_at = case when completed_at = now() then v_live else completed_at end,
    cancelled_at = case when cancelled_at = now() then v_live else cancelled_at end
  where id = p_job and now() in (created_at, accepted_at, started_at, submitted_at, approved_at, completed_at, cancelled_at);
  update sim.jobs set last_t = greatest(last_t, p_t) where job_id = p_job;
end $$;

-- pg_cron's notify_due(), then its reminders dated the way a 10-minute cron would have dated
-- them: 24 hours before the window, or just after the clean was taken if that was later.
create function sim._cron_notify() returns void language plpgsql as $$
begin
  perform sim.as_cron('cron notify_due', 'public.notify_due()');
  update public.notifications n set
    created_at = greatest(sim.tru(j.scheduled_window) - interval '24 hours' + interval '4 minutes',
                          coalesce(sim.tru(j.accepted_at), sim.tru(j.created_at)) + interval '6 minutes'),
    delivered_at = greatest(sim.tru(j.scheduled_window) - interval '24 hours' + interval '4 minutes',
                          coalesce(sim.tru(j.accepted_at), sim.tru(j.created_at)) + interval '6 minutes') + interval '3 seconds',
    body = replace(n.body, public.notify_when(j.scheduled_window), public.notify_when(sim.tru(j.scheduled_window)))
  from public.jobs j, sim.jobs s
  where n.job_id = j.id and s.job_id = j.id and n.kind = 'visit_reminder' and n.delivered_at is null and n.created_at = now();
end $$;

-- Between two simulator calls the database's real cron may have written reminders for
-- simulated cleans (it sees them in the frame, as "tomorrow"). They are adopted: dated and
-- worded like the simulator's own.
create function sim._adopt_reminders() returns void language plpgsql as $$
declare n bigint;
begin
  update public.notifications nt set
    created_at = greatest(sim.tru(j.scheduled_window) - interval '24 hours' + interval '4 minutes',
                          coalesce(sim.tru(j.accepted_at), sim.tru(j.created_at)) + interval '6 minutes'),
    delivered_at = greatest(sim.tru(j.scheduled_window) - interval '24 hours' + interval '4 minutes',
                          coalesce(sim.tru(j.accepted_at), sim.tru(j.created_at)) + interval '6 minutes') + interval '3 seconds',
    body = replace(nt.body, public.notify_when(j.scheduled_window), public.notify_when(sim.tru(j.scheduled_window)))
  from public.jobs j, sim.jobs s
  where nt.job_id = j.id and s.job_id = j.id and not s.frozen and nt.kind = 'visit_reminder'
    and nt.created_at >= sim.ts(sim.d() + 1, '0');
  get diagnostics n = row_count;
  if n > 0 then perform sim.note('note', 'reminders written by the real cron between calls', '', 'adopted and re-dated', n::text); end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- People
-- ---------------------------------------------------------------------------------------------
create function sim.photo(p_type text, p_stage text) returns text language sql immutable as $$
  select '/demo/rooms/' || case when p_type in ('kitchen', 'bathroom', 'bedroom', 'living') then p_type else 'living' end
         || '-' || p_stage || '.svg';
$$;

-- A new account, written the way the demo seats are written (migration 13): auth.users +
-- auth.identities; the app's own trigger creates the profile.
create function sim._create_user(p_uid uuid, p_t timestamptz) returns void language plpgsql as $$
declare p sim.people; v_hash text := (select pwd_hash from sim.cfg where id = 1);
begin
  perform sim._g();
  select * into p from sim.people where uid = p_uid;
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, email_change, email_change_token_new, recovery_token)
  values ('00000000-0000-0000-0000-000000000000', p.uid, 'authenticated', 'authenticated', p.email, v_hash,
    p_t + interval '3 minutes', '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('full_name', p.full_name, 'phone', p.phone), p_t, p_t + interval '3 minutes', '', '', '', '');
  insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
  values (gen_random_uuid(), p.uid, p.uid::text,
    jsonb_build_object('sub', p.uid::text, 'email', p.email, 'email_verified', true), 'email', p_t, p_t, p_t);
  update public.profiles set created_at = p_t where id = p.uid;
  update sim.people set created = true where uid = p.uid;
end $$;

-- The rooms a customer describes when booking: fixed per home, notes vary per booking.
create function sim._rooms(p_uid uuid, p_tier text, p_key text) returns jsonb language plpgsql stable as $$
declare
  p sim.people; res jsonb := '[]'::jsonb; i integer; r record; v_note text; v_det jsonb; cps jsonb;
  notes_k constant text[] := array['Grease on the range hood and backsplash.', 'Oven needs attention.', 'Counters and sink mostly.', 'Fridge shelves are sticky.', 'Crumbs under the toaster, sorry!', 'Please wipe cabinet fronts.'];
  notes_b constant text[] := array['Soap scum on the shower glass.', 'Hard water stains on the faucet.', 'Grout needs scrubbing.', 'Mirror and vanity please.', 'Tub ring.', 'Floor behind the toilet.'];
  notes_l constant text[] := array['Dog hair on the couch.', 'Dust the shelves and TV stand.', 'Vacuum under the cushions.', 'Kids'' toys can go in the bin.', 'Baseboards are dusty.', 'Spot on the rug by the window.'];
  notes_r constant text[] := array['Change sheets (clean set on the dresser).', 'Dust the ceiling fan.', 'Under the bed please.', 'Closet floor too.', 'Blinds are dusty.', 'Just a light tidy.'];
  notes_o constant text[] := array['Desk surface only, leave the papers.', 'Lint behind the dryer.', 'Shelves need dusting.'];
begin
  select * into p from sim.people where uid = p_uid;
  for r in
    select * from (
      select 0 as ord, 'Kitchen' as name, 'kitchen' as type
      union all select 10 + g, (array['Main Bath', 'Hall Bath', 'Half Bath'])[g], 'bathroom' from generate_series(1, least(ceil(p.baths)::integer, 3)) g
      union all select 20, 'Living Room', 'living'
      union all select 30 + g, (array['Primary Bedroom', 'Bedroom 2', 'Bedroom 3', 'Bedroom 4'])[g], 'bedroom' from generate_series(1, least(p.beds, 4)) g
      union all select 50, case when sim.u('home:' || p.n || ':xk') < 0.5 then 'Home Office' else 'Laundry Room' end, 'other'
                where sim.u('home:' || p.n || ':x') < 0.3
    ) t order by ord
  loop
    i := coalesce(i, 0) + 1;
    v_note := case when sim.u(p_key || 'n' || i) < 0.3 then ''
      else sim.pick(p_key || 'np' || i, case r.type when 'kitchen' then notes_k when 'bathroom' then notes_b
                                         when 'living' then notes_l when 'bedroom' then notes_r else notes_o end) end;
    v_det := null;
    if sim.u(p_key || 'd' || i) < 0.2 then
      cps := public.room_checkpoints(r.type, p_tier);
      v_det := jsonb_build_array(jsonb_build_object(
        'checkpoint', cps -> sim.ui(p_key || 'dc' || i, 0, jsonb_array_length(cps) - 1) ->> 'label',
        'url', sim.photo(r.type, 'dirty')));
    end if;
    res := res || jsonb_strip_nulls(jsonb_build_object('room_name', r.name, 'room_type', r.type, 'customer_note', v_note,
      'customer_photo_url', sim.photo(r.type, 'dirty'), 'detail_photos', v_det));
  end loop;
  return res;
end $$;

-- ===== install.sql part 3 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- setup: the cast and the calendar (nothing is written to the app's tables yet)
-- ---------------------------------------------------------------------------------------------
-- password: what the simulated accounts sign in with. The default is the demo seats' public
-- password, so the demo's "view as" picker (public.demo_cast()) can open them; null gives
-- every account a random password nobody knows.
create function sim.setup(seed integer default 42, days integer default 180, password text default 'clearsweep-demo')
returns jsonb language plpgsql as $$
declare
  v_owner uuid; v_n integer; v_start date; v_roles boolean := true; v_mode text := 'replica';
  f constant text[] := array['Avery','Bianca','Caleb','Dana','Elena','Felix','Grace','Hector','Isla','Jonah','Kira','Liam','Mona','Nolan','Olive','Pablo','Quinn','Rosa','Silas','Tessa','Umar','Vera','Wyatt','Ximena','Yusuf','Zoe','Anders','Bree','Cyrus','Delia','Emmett','Fiona','Gideon','Hana','Ivo','June','Kofi','Lena','Marco','Nadia'];
  l constant text[] := array['Abbott','Barros','Castillo','Dalton','Eklund','Fontaine','Gallagher','Hartman','Iverson','Jensen','Kowalski','Lindqvist','Moreno','Novak','Okafor','Pruitt','Quintero','Rasmussen','Sandoval','Thackeray','Underwood','Valdez','Whitfield','Xu','Yamada','Zielinski','Ashby','Bellamy','Corrigan','Dempsey','Easton','Forsythe','Granger','Holloway','Ibarra','Jacoby','Kessler','Lombardi','Mercer','Nakamura','Osei'];
  streets constant text[] := array['Maple St','Oakwood Ave','Pearl St','Huron River Dr','Packard Rd','Washtenaw Ave','Michigan Ave','Carpenter Rd','Textile Rd','Golfside Rd','Prospect Rd','Hewitt Rd','Stadium Blvd','Liberty St','Miller Ave','Platt Rd','Ellsworth Rd','Geddes Rd','Clark Rd','Whittaker Rd','Summit St','Forest Ave','Congress St','Grove St'];
  -- town, lat, lng
  local_t constant text[] := array['Ypsilanti','Ann Arbor','Ann Arbor','Ypsilanti','Pittsfield Twp','Superior Twp','Belleville','Canton','Ypsilanti Twp'];
  local_c constant numeric[] := array[42.2411,-83.6130, 42.2808,-83.7430, 42.2650,-83.7200, 42.2520,-83.6320, 42.2206,-83.7146, 42.3050,-83.6200, 42.2048,-83.4852, 42.3086,-83.4822, 42.2100,-83.5900];
  fee_t constant text[] := array['Saline','Dexter','Chelsea','Plymouth','Milan','Northville','Brighton','South Lyon','Whitmore Lake'];
  fee_c constant numeric[] := array[42.1667,-83.7816, 42.3384,-83.8886, 42.3181,-84.0205, 42.3714,-83.4702, 42.0853,-83.6824, 42.4311,-83.4833, 42.5295,-83.7802, 42.4606,-83.6516, 42.4395,-83.7452];
  out_t constant text[] := array['Jackson','Toledo','Lansing'];
  out_c constant numeric[] := array[42.2459,-84.4014, 41.6528,-83.5379, 42.7325,-84.5555];
  r record; v_town text; v_lat numeric; v_lng numeric; i integer; v_sqft integer; v_beds integer; v_baths numeric;
  v_area text; v_plan text; v_uid uuid; sc numeric; v_day integer; v_fl text[];
  crew_days constant integer[] := array[0, 0, 9, 24, 43, 68, 97, 128, 60, 174, 177];
begin
  perform sim.guard();
  if exists (select 1 from sim.cfg) then
    raise exception 'sim: already set up. Run select sim.teardown(); first.';
  end if;
  if days < 30 or days > 400 then raise exception 'sim: days must be between 30 and 400'; end if;
  select count(*), min(id::text)::uuid into v_n, v_owner from public.profiles where role = 'owner';
  if v_n <> 1 then raise exception 'sim: expected exactly one owner account, found %', v_n; end if;
  if exists (select 1 from auth.users where email like 'sim+%@clearsweep.demo') then
    raise exception 'sim: accounts named sim+NNN@clearsweep.demo already exist';
  end if;
  perform setval('sim.events_id_seq', 1, false);   -- event numbers feed the seeded draws
  v_start := sim.today() - days;
  sc := days / 180.0;
  perform set_config('sim.seed', seed::text, true);

  -- Can this session act as the API roles, and silence triggers without DDL?
  begin
    perform set_config('role', 'authenticated', true);
    perform set_config('role', 'service_role', true);
    perform set_config('role', 'anon', true);
    perform set_config('role', 'none', true);
  exception when others then v_roles := false;
  end;
  begin
    perform set_config('session_replication_role', 'replica', true);
    perform set_config('session_replication_role', 'origin', true);
  exception when others then v_mode := 'alter';
  end;

  insert into sim.cfg (seed, start_date, day, frame_date, owner, pwd_hash, use_roles, trig_mode, orig_rate_card, orig_require_vetting, baseline)
  values (seed, v_start, 0, sim.today(), v_owner,
          extensions.crypt(coalesce(password, gen_random_uuid()::text || gen_random_uuid()::text), extensions.gen_salt('bf')),
          v_roles, v_mode,
          (select to_jsonb(rc) from public.rate_card rc where id = 1),
          (select require_crew_vetting from public.app_settings where id = 1),
          sim._counts());

  -- Customers 1..60. rank decides who becomes a plan member, who lives where.
  for r in
    select n, row_number() over (order by sim.u('rank:' || n), n) as rk from generate_series(1, 60) n
  loop
    v_uid := overlay(md5(seed || ':customer:' || r.n) placing '51a00000' from 1 for 8)::uuid;
    v_plan := case when r.rk <= 6 then 'essential' when r.rk <= 15 then 'plus' when r.rk <= 20 then 'premium' end;
    v_area := case when r.rk in (21, 22, 23) then 'outside' when r.rk in (3, 9, 14, 19) or r.rk between 24 and 31 then 'fee' else 'local' end;
    if v_area = 'outside' then
      i := sim.ui('town:' || r.n, 1, 3); v_town := out_t[i]; v_lat := out_c[2*i-1]; v_lng := out_c[2*i];
    elsif v_area = 'fee' then
      i := sim.ui('town:' || r.n, 1, 9); v_town := fee_t[i]; v_lat := fee_c[2*i-1]; v_lng := fee_c[2*i];
    else
      i := sim.ui('town:' || r.n, 1, 9); v_town := local_t[i]; v_lat := local_c[2*i-1]; v_lng := local_c[2*i];
    end if;
    v_lat := round(v_lat + ((sim.u('lat:' || r.n) - 0.5) * 0.024)::numeric, 5);
    v_lng := round(v_lng + ((sim.u('lng:' || r.n) - 0.5) * 0.030)::numeric, 5);
    v_sqft := (700 + round((power(sim.u('sqft:' || r.n), 1.3) * 2500 / 50.0)::numeric) * 50)::integer;
    v_beds := least(5, greatest(1, round((v_sqft / 650.0 + sim.u('beds:' || r.n) - 0.5)::numeric)))::integer;
    v_baths := least(3.5, greatest(1, round(((v_sqft / 900.0 + sim.u('baths:' || r.n) * 0.8) * 2)::numeric) / 2.0));
    v_fl := case sim.ui('fl:' || r.n, 1, 8) when 1 then '{hardwood}' when 2 then '{vinyl}' when 3 then '{carpet}'
              when 4 then '{hardwood,tile}' when 5 then '{carpet,tile}' when 6 then '{vinyl,carpet}'
              when 7 then '{hardwood,stone}' else '{carpet,hardwood}' end::text[];
    v_day := least(days - 12, floor(days * 0.93 * power(((r.n - 1 + sim.u('join:' || r.n)) / 60.0)::numeric, 1.25))::integer);
    insert into sim.people (uid, kind, n, email, full_name, phone, join_day, town, address, lat, lng,
      sqft, beds, baths, flooring, cond, plan, wd, win, every_days, area)
    values (v_uid, 'customer', r.n, 'sim+' || lpad(r.n::text, 3, '0') || '@clearsweep.demo',
      f[1 + (r.n - 1) % 40] || ' ' || l[1 + ((r.n - 1) * 3) % 41],
      '(734) 555-' || lpad((100 + r.n)::text, 4, '0'), v_day, v_town,
      sim.ui('num:' || r.n, 100, 4800) || ' ' || sim.pick('st:' || r.n, streets) || ', ' || v_town || case when v_town = 'Toledo' then ', OH' else ', MI' end,
      v_lat, v_lng, v_sqft, v_beds, v_baths, v_fl,
      (array['light', 'moderate', 'moderate', 'heavy'])[sim.ui('cond:' || r.n, 1, 4)],
      v_plan,
      (array[6, 5, 0, 4, 3, 2, 1])[sim.wpick('wd:' || r.n, array[28, 16, 12, 12, 11, 11, 10])]::smallint,
      (array['morning', 'midday', 'afternoon', 'evening'])[sim.wpick('win:' || r.n, array[40, 25, 25, 10])],
      case when v_plan is not null then 45 else (array[6, 9, 12, 18])[sim.wpick('every:' || r.n, array[24, 24, 30, 22])] end,
      v_area);
    perform sim.ev(sim.ts(v_start + v_day, sim.tod('signup:' || r.n, 8, 21)), 'signup', null, v_uid);
  end loop;

  -- Cleaners 1..8 join over time; 9's invite runs out; 10 and 11 are still pending at the end.
  for i in 1 .. 11 loop
    v_uid := overlay(md5(seed || ':crew:' || i) placing '51a0c000' from 1 for 8)::uuid;
    v_day := case when i <= 2 then 0 else least(days - (case i when 10 then 6 when 11 then 3 else 20 end), round(crew_days[i] * sc))::integer end;
    insert into sim.people (uid, kind, n, email, full_name, phone, join_day, town, address, lat, lng, role_note)
    values (v_uid, 'crew', i, 'sim+' || (900 + i) || '@clearsweep.demo',
      f[1 + (60 + i - 1) % 40] || ' ' || l[1 + ((60 + i - 1) * 3) % 41],
      '(734) 555-' || lpad((900 + i)::text, 4, '0'), v_day,
      local_t[1 + i % 9], local_t[1 + i % 9] || ', MI',
      round(local_c[2 * (1 + i % 9) - 1] + ((sim.u('clat:' || i) - 0.5) * 0.02)::numeric, 5),
      round(local_c[2 * (1 + i % 9)] + ((sim.u('clng:' || i) - 0.5) * 0.02)::numeric, 5),
      case when i = 9 then 'expires' when i >= 10 then 'pending' else 'regular' end);
    perform sim.ev(sim.ts(v_start + v_day, case when i <= 2 then make_interval(hours => 7, mins => 30 + i * 4) else sim.tod('inv:' || i, 9, 11) end),
                   'invite', null, v_uid);
    if i = 4 then  -- the owner pulls this invite back and sends it again two days later
      perform sim.ev(sim.ts(v_start + v_day + 1, sim.tod('rev:' || i, 9, 11)), 'invite_revoke', null, v_uid);
      perform sim.ev(sim.ts(v_start + v_day + 2, sim.tod('inv2:' || i, 9, 11)), 'invite', null, v_uid, '{"again":true}');
    end if;
    if i = 9 then
      perform sim.ev(sim.ts(v_start + v_day + 16, '10 hours'), 'invite_probe', null, v_uid);
    end if;
  end loop;

  -- The owner's calendar.
  perform sim.ev(sim.ts(v_start + round(20 * sc)::integer, '13 hours'), 'probe');
  perform sim.ev(sim.ts(v_start + round(75 * sc)::integer, '13 hours 30 minutes'), 'observe');
  perform sim.ev(sim.ts(v_start + round(62 * sc)::integer, '9 hours 20 minutes'), 'rate', null, null, '{"step":1}');
  perform sim.ev(sim.ts(v_start + round(88 * sc)::integer, '10 hours 5 minutes'), 'hub2');
  perform sim.ev(sim.ts(v_start + round(100 * sc)::integer, '9 hours 30 minutes'), 'gate', null, null, '{"on":true}');
  perform sim.ev(sim.ts(v_start + round(118 * sc)::integer, '7 hours 20 minutes'), 'deactivate', null,
                 (select uid from sim.people where kind = 'crew' and n = 3));
  perform sim.ev(sim.ts(v_start + round(131 * sc)::integer, '9 hours 45 minutes'), 'rate', null, null, '{"step":2}');
  perform sim.ev(sim.ts(v_start + round(165 * sc)::integer, '9 hours 10 minutes'), 'gate', null, null, '{"on":false}');

  return jsonb_build_object('seed', seed, 'first_day', v_start, 'days', days,
    'customers', 60, 'cleaners_invited', 11, 'act_as_api_roles', v_roles, 'trigger_mode', v_mode,
    'next', format('select sim.run_days(10);  -- %s times, then select sim.finish();', ceil(days / 10.0)));
end $$;

-- Row counts of the app's tables (used for the before / after comparison and by sim.check()).
-- One-off for a database that was populated before the demo's "view as" picker existed: gives
-- every simulated account the demo seats' password (or the one passed), and makes accounts the
-- simulation creates later use it too. Demo databases only (sim.guard()); public.go_live()
-- locks every @clearsweep.demo account, these included.
create function sim.enable_signin(password text default 'clearsweep-demo') returns jsonb language plpgsql as $$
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

create function sim._counts() returns jsonb language plpgsql as $$
declare r record; res jsonb := '{}'::jsonb; n bigint;
begin
  for r in
    select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and ((n.nspname = 'public') or (n.nspname = 'auth' and c.relname in ('users', 'identities')))
    order by 1, 2
  loop
    execute format('select count(*) from %I.%I', r.nspname, r.relname) into n;
    res := res || jsonb_build_object(case when r.nspname = 'public' then r.relname else r.nspname || '.' || r.relname end, n);
  end loop;
  return res;
end $$;

-- ===== install.sql part 4 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- Booking
-- ---------------------------------------------------------------------------------------------
create function sim._pick_day(p_key text, p_lo integer, p_hi integer) returns date language plpgsql stable as $$
declare w numeric[] := '{}'; i integer; d date;
  dw constant numeric[] := array[1.5, 0.8, 0.85, 0.9, 1.0, 1.3, 2.2];  -- Sunday .. Saturday
begin
  for i in p_lo .. p_hi loop
    d := sim.d() + i;
    w := w || (dw[1 + extract(dow from d)::integer] / (1 + 0.08 * (i - p_lo)));
  end loop;
  return sim.d() + p_lo + sim.wpick(p_key, w) - 1;
end $$;
create function sim._slot(p_key text, p_pref text) returns interval language sql stable as $$
  select make_interval(hours => case case when sim.u(p_key) < 0.6 and p_pref is not null then p_pref
                                          else sim.pick(p_key || 's', array['morning', 'midday', 'afternoon', 'evening']) end
                                     when 'morning' then 8 when 'midday' then 11 when 'afternoon' then 14 else 17 end);
$$;

-- Quote, then confirm, exactly as the booking wizard does (quote_job -> confirm_clean with the
-- quoted total / deposit / cancellation terms). Returns the job id, or null when refused.
create function sim._book(p_uid uuid, p_kind text, p_tier text, p_cond text, p_w_live timestamptz, p_plan text,
                          p_key text, p_expect text default null) returns uuid language plpgsql as $$
declare
  p sim.people; q jsonb; x text; v_req uuid := gen_random_uuid(); v_args text; v_head text; v_job uuid;
  v_notes text; v_card text; v_rooms jsonb; v_expect text := p_expect;
  notes constant text[] := array['Side door is easiest. Street parking only.', 'Two-story house, bedrooms upstairs.', 'Apartment 2B, buzzer is on the left.', 'Ranch with a finished basement (basement not included).', 'Please use the garage entry.', 'Townhouse, three levels. Dog is friendly.'];
begin
  select * into p from sim.people where uid = p_uid;
  x := sim.as_user(p_uid, 'quote_job', format('public.quote_job(%L, %L, %s, %s, %s, %L::text[], %L, %s, %s, %L::timestamptz, %L)',
         p_kind, p_tier, p.sqft, p.beds, p.baths, p.flooring, p_cond, p.lat, p.lng, p_w_live, p_plan));
  if x is null then return null; end if;
  q := x::jsonb;
  if p.area = 'outside' then
    if (q ->> 'serviceable')::boolean then perform sim.note('error', 'quote_job', '', 'an address outside the service area was quoted as serviceable'); end if;
    v_expect := coalesce(v_expect, 'Outside our service area');
  end if;
  v_rooms := sim._rooms(p_uid, q ->> 'tier', p_key);
  v_notes := case when sim.u(p_key || 'ln') < 0.45 then sim.pick(p_key || 'lnp', notes) end;
  v_card := lpad(((p.n * 2371) % 10000)::text, 4, '0');
  v_args := format('%L, %L, %L, %s, %s, %s, %s, %s, %L::text[], %L, ', p_kind, p_tier, p.address, p.lat, p.lng, p.sqft, p.beds, p.baths, p.flooring, p_cond);
  v_head := format('public.confirm_clean(%L::uuid, %s, %s, %s, ', v_req, q ->> 'total', q ->> 'deposit', q ->> 'cancel_free_hours');

  if v_expect is null then
    -- Things a real customer runs into before the booking goes through.
    if sim.u(p_key || 'x1') < 0.015 then   -- the price moved between the quote and the tap
      perform sim.as_user(p_uid, 'confirm_clean (stale quote)',
        format('public.confirm_clean(%L::uuid, %s, %s, %s, ', gen_random_uuid(), (q ->> 'total')::numeric + 5, q ->> 'deposit', q ->> 'cancel_free_hours')
        || v_args || format('%L::timestamptz, %L::timestamptz, %L, %L::jsonb, %L, %L)', p_w_live, p_w_live + interval '3 hours', v_notes, v_rooms, p_plan, v_card),
        'Your quote changed%');
    end if;
    if sim.u(p_key || 'x2') < 0.012 then   -- a date beyond the booking horizon
      perform sim.as_user(p_uid, 'confirm_clean (too far ahead)',
        format('public.confirm_clean(%L::uuid, %s, %s, %s, ', gen_random_uuid(), q ->> 'total', q ->> 'deposit', q ->> 'cancel_free_hours')
        || v_args || format('%L::timestamptz, %L::timestamptz, %L, %L::jsonb, %L, %L)', p_w_live + interval '200 days', p_w_live + interval '200 days 3 hours', v_notes, v_rooms, p_plan, v_card),
        'Pick a date within the next%');
    end if;
    if sim.u(p_key || 'x3') < 0.012 then   -- a room without its overview photo
      perform sim.as_user(p_uid, 'confirm_clean (room without photo)',
        format('public.confirm_clean(%L::uuid, %s, %s, %s, ', gen_random_uuid(), q ->> 'total', q ->> 'deposit', q ->> 'cancel_free_hours')
        || v_args || format('%L::timestamptz, %L::timestamptz, %L, %L::jsonb, %L, %L)', p_w_live, p_w_live + interval '3 hours', v_notes,
                            v_rooms || '[{"room_name":"Garage","room_type":"other"}]'::jsonb, p_plan, v_card),
        'Every room needs a name and an overview photo');
    end if;
  end if;

  x := sim.as_user(p_uid, 'confirm_clean', v_head || v_args
         || format('%L::timestamptz, %L::timestamptz, %L, %L::jsonb, %L, %L)', p_w_live, p_w_live + interval '3 hours', v_notes, v_rooms, p_plan, v_card),
         v_expect);
  if x is null or x = '' then return null; end if;
  v_job := x::uuid;

  if sim.u(p_key || 'x4') < 0.02 then   -- the confirm request is sent twice (flaky connection)
    x := sim.as_user(p_uid, 'confirm_clean (replay)', v_head || v_args
           || format('%L::timestamptz, %L::timestamptz, %L, %L::jsonb, %L, %L)', p_w_live, p_w_live + interval '3 hours', v_notes, v_rooms, p_plan, v_card));
    if x is distinct from v_job::text then
      perform sim.note('error', 'confirm_clean (replay)', '', 'replaying a checkout did not return the same job');
    end if;
  end if;
  if sim.u(p_key || 'x5') < 0.012 then  -- same checkout, different details
    perform sim.as_user(p_uid, 'confirm_clean (replay, changed)', v_head || v_args
           || format('%L::timestamptz, %L::timestamptz, %L, %L::jsonb, %L, %L)', p_w_live, p_w_live + interval '3 hours', 'changed my mind', v_rooms, p_plan, v_card),
           'This checkout already confirmed an earlier booking%');
  end if;
  return v_job;
end $$;

-- Decides, from the seed, how a newly booked job will go, and queues its first events.
create function sim._register(p_job uuid, p_t timestamptz, p_auto boolean) returns void language plpgsql as $$
declare
  j public.jobs; v_seq integer; w timestamptz; lead integer; o text; r double precision; d0 date := sim.d(); key text;
  v_touch boolean; v_scope boolean; v_rs text; v_hb boolean; v_rev text; t timestamptz; wd date;
begin
  update sim.cfg set job_seq = job_seq + 1 where id = 1 returning job_seq into v_seq;
  select * into j from public.jobs where id = p_job;
  w := sim.tru(j.scheduled_window); wd := sim.ldate(w); lead := wd - d0; key := 'job:' || v_seq || ':';
  r := sim.q(v_seq, 'outcome');
  o := case when r < 0.040 then 'cancel_free' when r < 0.065 then 'cancel_late' when r < 0.080 then 'owner_cancel'
            when r < 0.102 then 'noshow_cust' when r < 0.114 then 'noshow_crew' else 'ok' end;
  if o = 'cancel_free' and lead < 4 then o := 'cancel_late'; end if;
  if o = 'owner_cancel' and lead < 1 then o := 'ok'; end if;
  v_touch := o in ('ok', 'noshow_crew') and sim.q(v_seq, 'touch') < 0.125;
  v_scope := o in ('ok', 'noshow_crew') and j.booking_type <> 'credit_deep' and j.estimated_price > 0 and sim.q(v_seq, 'scope') < 0.058;
  r := sim.q(v_seq, 'resched');
  v_rs := case when o <> 'ok' then 'none' when r < 0.035 then 'cust' when r < 0.05 then 'close' when r < 0.07 then 'owner' else 'none' end;
  if v_rs = 'cust' and lead < 4 then v_rs := 'close'; end if;
  if v_rs in ('close', 'owner') and lead < 1 then v_rs := 'none'; end if;
  v_hb := o = 'ok' and lead >= 3 and sim.q(v_seq, 'hb') < 0.04;
  r := sim.q(v_seq, 'rev');
  v_rev := case when r < 0.5 then 'same_day' when r < 0.75 or v_touch then 'next_morning' else 'ignore' end;

  insert into sim.jobs (job_id, seq, cust, kind, auto, outcome, touchup, scope, scope_ok, review_class, handback, last_t)
  values (p_job, v_seq, j.customer_id, j.booking_type, p_auto, o, v_touch, v_scope, sim.u(key || 'scopeok') < 0.7, v_rev, v_hb, p_t);

  -- Most cleans are claimed or assigned within hours; one in six sits on the board for a day or two.
  t := case when j.rush then p_t + sim.mins(key || 'dsp', 8, 40)
            when lead >= 3 and sim.u(key || 'slow') < 0.17
              then sim.ts(d0 + sim.ui(key || 'slowd', 1, least(lead - 2, 3)), sim.tod(key || 'slowt', 8, 20))
            when p_auto then p_t + sim.mins(key || 'dsp', 40, 420)
            else sim.awake(p_t + sim.mins(key || 'dsp', 15, 600), key || 'dspw') end;
  perform sim.ev(t, 'dispatch', p_job);
  if sim.u(key || 'acc') < (case when p_auto then 0.12 else 0.42 end) then
    perform sim.ev(case when p_auto then sim.awake(p_t + sim.mins(key || 'acct', 300, 1500), key || 'accw') else p_t + sim.mins(key || 'acct', 2, 30) end, 'access', p_job);
  end if;
  if lead >= 1 and sim.u(key || 'chat') < 0.38 then
    t := greatest(p_t + interval '20 minutes', sim.ts(wd - 1, sim.tod(key || 'chatt', 16, 21)));
    perform sim.ev(t, 'msg', p_job, null, '{"from":"customer","topic":"before"}');
    perform sim.ev(t + sim.mins(key || 'chatr', 6, 45), 'msg', p_job, null, '{"from":"crew","topic":"before_reply"}');
    if sim.u(key || 'chat3') < 0.4 then
      perform sim.ev(t + sim.mins(key || 'chatr', 6, 45) + sim.mins(key || 'chatr3', 2, 20), 'msg', p_job, null, '{"from":"customer","topic":"thanks"}');
    end if;
  end if;
  if sim.u(key || 'onote') < 0.07 then
    perform sim.ev(sim.awake(p_t + sim.mins(key || 'onotet', 30, 400), key || 'onotew'), 'owner_note', p_job);
  end if;

  if o = 'cancel_free' then
    t := greatest(p_t + interval '25 minutes', sim.ts(d0 + sim.ui(key || 'cd', 0, lead - 4), sim.tod(key || 'ct', 8, 21)));
    perform sim.ev(t, 'cancel', p_job);
  elsif o = 'cancel_late' then
    t := case when lead >= 1 then greatest(p_t + interval '25 minutes', sim.ts(wd - 1, sim.tod(key || 'ct', 9, 21)))
              else p_t + (w - p_t) * (0.2 + 0.5 * sim.u(key || 'ct')) end;
    perform sim.ev(t, 'cancel', p_job);
  elsif o = 'owner_cancel' then
    t := greatest(p_t + interval '30 minutes', sim.ts(wd - least(lead, sim.ui(key || 'cd', 1, 2)), sim.tod(key || 'ct', 9, 17)));
    perform sim.ev(t, 'owner_cancel', p_job);
  end if;
  if v_rs = 'cust' then
    t := greatest(p_t + interval '25 minutes', sim.ts(d0 + sim.ui(key || 'rd', 0, lead - 4), sim.tod(key || 'rt', 8, 21)));
    perform sim.ev(t, 'resched', p_job, null, '{"mode":"cust"}');
  elsif v_rs = 'close' then
    t := sim.ts(wd - 1, sim.tod(key || 'rt', 9, 20));
    if t > p_t + interval '20 minutes' then perform sim.ev(t, 'resched', p_job, null, '{"mode":"close"}'); end if;
  elsif v_rs = 'owner' then
    t := sim.ts(wd - 1, sim.tod(key || 'rt', 9, 12));
    if t > p_t + interval '30 minutes' then perform sim.ev(t, 'resched', p_job, null, '{"mode":"owner"}'); end if;
  end if;
  perform sim.ev(w + sim.mins(key || 'st', -5, 35), 'start', p_job);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Crew scheduling
-- ---------------------------------------------------------------------------------------------
-- The app's rule since 0.8.1 (CS012), written out again here so the simulator checks it
-- independently: does this cleaner hold another clean whose arrival window overlaps this one?
create function sim._busy(p_crew uuid, p_job uuid, p_window timestamptz, p_end timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from public.jobs h
                 where h.crew_id = p_crew and h.id <> p_job and h.status in ('accepted', 'in_progress', 'scope_adjustment_pending')
                   and h.scheduled_window < coalesce(p_end, p_window + interval '2 hours')
                   and coalesce(h.scheduled_end, h.scheduled_window + interval '2 hours') > p_window);
$$;
-- A cleaner is free for a job when they have at most one other clean that Detroit day, its
-- arrival window starts at least six hours away, and the app would not refuse it as overlapping.
create function sim._crew_free(p_crew uuid, p_job uuid) returns boolean language sql stable as $$
  select count(*) < 2 and coalesce(min(abs(extract(epoch from (o.scheduled_window - j.scheduled_window)))), 1e9) >= 6 * 3600
         and not sim._busy(p_crew, j.id, j.scheduled_window, j.scheduled_end)
  from public.jobs j
  left join public.jobs o on o.crew_id = p_crew and o.id <> j.id
    and o.status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up')
    and o.scheduled_window >= sim.ts(sim.ldate(j.scheduled_window), '0')
    and o.scheduled_window < sim.ts(sim.ldate(j.scheduled_window) + 1, '0')
  where j.id = p_job
  group by j.id;
$$;
create function sim._pick_crew(p_job uuid, p_excl uuid[]) returns uuid language sql stable as $$
  select p.uid
  from sim.people p
  join public.profiles pr on pr.id = p.uid and pr.role = 'crew' and pr.crew_active
  join public.jobs j on j.id = p_job
  join sim.jobs s on s.job_id = j.id
  where p.kind = 'crew' and p.joined and not (p.uid = any (p_excl))
    and (not (select require_crew_vetting from public.app_settings where id = 1)
         or exists (select 1 from public.crew_vetting v where v.crew_id = p.uid and v.id_checked and v.background_checked))
    and sim._crew_free(p.uid, p_job)
  order by
    -- a customer's regular cleaner first
    (p.uid = (select o.crew from sim.jobs o where o.cust = s.cust and o.done and o.crew is not null and o.job_id <> s.job_id
              order by o.seq desc limit 1)) desc nulls last,
    (select count(*) from public.jobs o where o.crew_id = p.uid and o.status in ('accepted', 'in_progress')
       and o.scheduled_window between j.scheduled_window - interval '3 days' and j.scheduled_window + interval '3 days'),
    sim.u('pick:' || s.seq || ':' || p.n)
  limit 1;
$$;

-- A job that is over for the simulator: its remaining events go; a cancelled first clean may be rebooked.
create function sim._closed(p_job uuid, p_t timestamptz, p_cancelled boolean) returns void language plpgsql as $$
declare s sim.jobs; p sim.people;
begin
  select * into s from sim.jobs where job_id = p_job;
  update sim.jobs set done = true where job_id = p_job;
  delete from sim.events where job_id = p_job;
  select * into p from sim.people where uid = s.cust;
  if p_cancelled then
    if s.kind = 'baseline_deep' and sim.u('job:' || s.seq || ':rebook') < 0.75 then
      perform sim.ev(sim.awake(p_t + sim.mins('job:' || s.seq || ':rebookt', 600, 8000), 'job:' || s.seq || ':rebookw'), 'book_baseline', null, s.cust);
    end if;
    return;
  end if;
  if s.kind = 'baseline_deep' then
    if exists (select 1 from public.profiles where id = s.cust and subscription_status = 'active') then
      perform sim.ev(sim.awake(p_t + sim.mins('cust:' || p.n || ':pref', 5, 1200), 'cust:' || p.n || ':prefw'), 'set_pref', null, s.cust);
    end if;
    perform sim.ev(sim.awake(p_t + make_interval(secs => round(p.every_days * 86400 * (0.5 + 0.6 * sim.u('cust:' || p.n || ':first')))), 'cust:' || p.n || ':firstw'),
                   'book', null, s.cust, '{"i":1}');
  end if;
  if sim.u('job:' || s.seq || ':probe') < 0.012 then
    perform sim.ev(sim.awake(p_t + interval '20 hours', 'job:' || s.seq || ':probew'), 'pay_probe', p_job);
  end if;
  if sim.u('job:' || s.seq || ':ty') < 0.12 then
    perform sim.ev(p_t + sim.mins('job:' || s.seq || ':tyt', 3, 90), 'msg', p_job, null, '{"from":"customer","topic":"after"}');
  end if;
end $$;

-- The owner sorts out a clean nobody can take: move it a day or two, or cancel with a refund.
-- Moves a clean to a new window, as its customer or as the owner. Since 0.8.1 the app refuses
-- to move an assigned clean onto another clean of its cleaner (CS012). The simulator knows
-- beforehand (sim._busy) and plays it the way the screens suggest: the customer is refused and
-- writes to the office (the caller's part); the owner is refused, takes the cleaner off the
-- clean and moves it then. Returns null when the clean was not moved.
create function sim._move(p_job uuid, p_owner boolean, p_w timestamptz, p_e timestamptz) returns text language plpgsql as $$
declare j public.jobs; x text;
  v_call text := format('public.reschedule_job(%L, %L::timestamptz, %L::timestamptz)', p_job, p_w, p_e);
begin
  select * into j from public.jobs where id = p_job;
  if j.crew_id is null or not sim._busy(j.crew_id, j.id, p_w, p_e) then
    if p_owner then return sim.as_owner('reschedule_job (owner)', v_call); end if;
    return sim.as_user(j.customer_id, 'reschedule_job', v_call);
  end if;
  if not p_owner then
    perform sim.as_user(j.customer_id, 'reschedule_job (cleaner not free)', v_call, 'CS012');
    return null;
  end if;
  perform sim.as_owner('reschedule_job (owner, cleaner not free)', v_call, 'CS012');
  x := sim.as_owner('assign_job (unassign)', format('public.assign_job(%L, null)', p_job));
  if x is null then return null; end if;
  update sim.jobs set crew = null where job_id = p_job;
  return sim.as_owner('reschedule_job (owner)', v_call);
end $$;

create function sim._rescue(p_job uuid, p_t timestamptz) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; w timestamptz; nw timestamptz; x text; key text;
begin
  select * into j from public.jobs where id = p_job; select * into s from sim.jobs where job_id = p_job;
  if j.status not in ('open', 'accepted') then return; end if;
  key := 'job:' || s.seq || ':resc' || s.rescued || ':';
  w := sim.tru(j.scheduled_window);
  if s.rescued < 2 then
    nw := sim.ts(greatest(sim.ldate(w) + sim.ui(key || 'd', 1, 2), sim.d() + 1), (w at time zone sim.tz())::time::interval);
    x := sim._move(p_job, true, sim.live(nw), sim.live(nw) + (j.scheduled_end - j.scheduled_window));
    if x is not null then
      perform sim._settle(p_job, p_t);
      update sim.jobs set rescued = rescued + 1 where job_id = p_job;
      delete from sim.events where job_id = p_job and kind in ('start', 'dispatch');
      perform sim.ev(nw + sim.mins(key || 'st', -5, 35), 'start', p_job);
      if (select status from public.jobs where id = p_job) = 'open' then   -- it was open, or its cleaner was not free at the new time
        perform sim.ev(p_t + sim.mins(key || 'dsp', 20, 90), 'dispatch', p_job);
      end if;
      perform sim.ev(p_t + interval '3 minutes', 'msg', p_job, null, '{"from":"owner","topic":"moved"}');
      return;
    end if;
  end if;
  x := sim.as_owner('owner_cancel_job', format('public.owner_cancel_job(%L, true, %L)', p_job, 'No cleaner available that day. Deposit refunded.'));
  if x is not null then perform sim._settle(p_job, p_t); perform sim._closed(p_job, p_t, true); end if;
end $$;

create function sim._h_dispatch(e sim.events) returns void language plpgsql as $$
declare
  j public.jobs; s sim.jobs; w timestamptz; c uuid; uc uuid; x text; v_assign boolean; key text;
  v_gate boolean := (select require_crew_vetting from public.app_settings where id = 1);
  v_try integer := coalesce((e.data ->> 'try')::integer, 0);
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null or j.status <> 'open' then return; end if;
  key := 'job:' || s.seq || ':d' || e.id || ':';
  w := sim.tru(j.scheduled_window);
  if w <= e.at then return; end if;   -- the start event deals with it
  c := sim._pick_crew(j.id, s.excl);
  if c is null then
    if sim.ldate(w) - sim.d() >= 2 then
      perform sim.ev(sim.ts(sim.d() + 1, sim.tod(key || 'retry', 9, 11)), 'dispatch', j.id);
    else
      perform sim._rescue(j.id, e.at);
    end if;
    return;
  end if;
  if v_gate and (select gate_tries from sim.cfg where id = 1) < 6 then
    select p.uid into uc from sim.people p join public.profiles pr on pr.id = p.uid and pr.role = 'crew' and pr.crew_active
    where p.kind = 'crew' and p.joined
      and not exists (select 1 from public.crew_vetting v where v.crew_id = p.uid and v.id_checked and v.background_checked)
    order by p.n limit 1;
    if uc is not null then
      perform sim.as_user(uc, 'accept_job (checks not on file)', format('public.accept_job(%L)', j.id), 'Your ID and background checks%');
      if (select gate_tries from sim.cfg where id = 1) = 0 then
        perform sim.as_owner('assign_job (checks not on file)', format('public.assign_job(%L, %L)', j.id, uc), 'This cleaner''s ID and background checks%');
      end if;
      update sim.cfg set gate_tries = gate_tries + 1 where id = 1;
    end if;
  end if;
  v_assign := sim.u(key || 'mode') < case when s.auto or j.rush then 0.55 else 0.3 end;
  if v_assign then
    x := sim.as_owner('assign_job', format('public.assign_job(%L, %L)', j.id, c));
  else
    x := sim.as_user(c, 'accept_job', format('public.accept_job(%L)', j.id));
  end if;
  if x is null then
    if v_try < 3 then perform sim.ev(e.at + interval '1 hour', 'dispatch', j.id, null, jsonb_build_object('try', v_try + 1)); end if;
    return;
  end if;
  perform sim._settle(j.id, e.at);
  update sim.jobs set crew = c where job_id = j.id;
  if not v_assign and sim.u(key || 'late') < 0.03 then
    select p.uid into uc from sim.people p join public.profiles pr on pr.id = p.uid and pr.role = 'crew' and pr.crew_active
    where p.kind = 'crew' and p.joined and p.uid <> c
      and (not v_gate or exists (select 1 from public.crew_vetting v where v.crew_id = p.uid and v.id_checked and v.background_checked))
    order by sim.u(key || 'latec' || p.n) limit 1;
    if uc is not null then
      perform sim.as_user(uc, 'accept_job (already taken)', format('public.accept_job(%L)', j.id), 'This job was already taken');
    end if;
  end if;
  if s.handback and sim.ldate(w) - sim.d() >= 2 then
    perform sim.ev(greatest(e.at + interval '2 hours', sim.ts(sim.ldate(w) - 1, sim.tod(key || 'hb', 9, 19))), 'handback', j.id);
    update sim.jobs set handback = false where job_id = j.id;
  end if;
end $$;

create function sim._h_handback(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; x text;
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.status <> 'accepted' or j.crew_id is null or sim.tru(j.scheduled_window) <= e.at then return; end if;
  perform sim._msg(j.id, j.crew_id, 'So sorry, something came up and I can''t make this one. Handing it back so someone else can take it.', e.at - interval '2 minutes');
  x := sim.as_user(j.crew_id, 'release_job', format('public.release_job(%L)', j.id));
  if x is null then return; end if;
  perform sim._settle(j.id, e.at);
  update sim.jobs set excl = excl || j.crew_id, crew = null where job_id = j.id;
  perform sim.ev(e.at + sim.mins('job:' || s.seq || ':hbd', 20, 120), 'dispatch', j.id);
end $$;

create function sim._h_reassign(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; c uuid; x text;
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.status <> 'accepted' or j.crew_id is null then return; end if;
  if sim._crew_free(j.crew_id, j.id) and exists (select 1 from public.profiles where id = j.crew_id and crew_active) then return; end if;
  c := sim._pick_crew(j.id, s.excl || j.crew_id);
  if c is not null then
    x := sim.as_owner('assign_job (reassign)', format('public.assign_job(%L, %L)', j.id, c));
    if x is not null then update sim.jobs set crew = c, excl = excl || j.crew_id where job_id = j.id; end if;
  else
    x := sim.as_owner('assign_job (unassign)', format('public.assign_job(%L, null)', j.id));
    if x is not null then
      update sim.jobs set crew = null, excl = excl || j.crew_id where job_id = j.id;
      perform sim.ev(e.at + interval '45 minutes', 'dispatch', j.id);
    end if;
  end if;
  perform sim._settle(j.id, e.at);
end $$;

create function sim._h_cancel(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; w timestamptz; free_h numeric; v_ref boolean; x text; key text;
  reasons constant text[] := array['Plans changed', 'Family visiting that day', 'Out of town', 'Found another time that works better', 'Not feeling well', 'Schedule conflict at work'];
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null or j.status not in ('open', 'accepted') then return; end if;
  key := 'job:' || s.seq || ':cx:';
  free_h := coalesce((j.quote ->> 'cancel_free_hours')::numeric, 48);
  w := sim.tru(j.scheduled_window);
  -- Only cancel when the refund rule gives the same answer at any hour of the simulated day.
  if w - sim.ts(sim.d() + 1, '0') >= make_interval(secs => free_h * 3600) then v_ref := true;
  elsif w - sim.ts(sim.d(), '0') < make_interval(secs => free_h * 3600) then v_ref := false;
  else
    perform sim.ev(sim.ts(sim.d() + 1, sim.tod(key || 'tomorrow', 9, 20)), 'cancel', j.id);
    return;
  end if;
  if j.deposit_amount > 0 and sim.u(key || 'stale') < 0.15 then
    perform sim.as_user(j.customer_id, 'confirm_cancellation (terms changed)',
      format('public.confirm_cancellation(%L, %L, %L)', j.id, 'x', not v_ref), 'The cancellation deadline changed the refund%');
  end if;
  x := sim.as_user(j.customer_id, 'confirm_cancellation',
         format('public.confirm_cancellation(%L, %L, %L)', j.id, sim.pick(key || 'why', reasons), v_ref));
  if x is null then return; end if;
  if ((x::jsonb) ->> 'refunded')::boolean is distinct from v_ref then
    perform sim.note('error', 'confirm_cancellation', '', 'refund decision differs from the 48-hour rule');
  end if;
  perform sim._settle(j.id, e.at);
  perform sim._closed(j.id, e.at, true);
end $$;

create function sim._h_owner_cancel(e sim.events) returns void language plpgsql as $$
declare j public.jobs; x text;
begin
  select * into j from public.jobs where id = e.job_id;
  if j.id is null or j.status not in ('open', 'accepted') then return; end if;
  perform sim._msg(j.id, sim.owner(), 'We''re very sorry: we have to cancel this clean. Your deposit is being refunded in full.', e.at - interval '1 minute');
  x := sim.as_owner('owner_cancel_job', format('public.owner_cancel_job(%L, true, %L)', j.id,
         sim.pick('job:' || (select seq from sim.jobs where job_id = j.id) || ':ocr', array['Cleaner out sick, no cover available', 'Severe weather', 'Equipment problem', 'Double-booked by mistake'])));
  if x is null then return; end if;
  perform sim._settle(j.id, e.at);
  perform sim._closed(j.id, e.at, true);
end $$;

create function sim._h_resched(e sim.events) returns void language plpgsql as $$
declare
  j public.jobs; s sim.jobs; w timestamptz; nw timestamptz; free_h numeric; x text; key text; v_mode text := e.data ->> 'mode';
  p sim.people;
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null or j.status not in ('open', 'accepted') then return; end if;
  select * into p from sim.people where uid = j.customer_id;
  key := 'job:' || s.seq || ':rs' || e.id || ':';
  free_h := coalesce((j.quote ->> 'cancel_free_hours')::numeric, 48);
  w := sim.tru(j.scheduled_window);
  if v_mode = 'cust' and w - sim.ts(sim.d() + 1, '0') < make_interval(secs => free_h * 3600) then v_mode := 'close'; end if;
  if v_mode = 'cust' then
    nw := sim.ts(sim.ldate(w) + sim.ui(key || 'd', 1, 6), sim._slot(key || 'slot', p.win));
    x := sim._move(j.id, false, sim.live(nw), sim.live(nw) + interval '3 hours');
    if x is null and j.crew_id is not null and sim._busy(j.crew_id, j.id, sim.live(nw), sim.live(nw) + interval '3 hours') then
      -- "Your cleaner isn't free in that arrival window. Choose another time, or message us."
      perform sim._msg(j.id, j.customer_id, 'Hi, I need to move my clean but the app says my cleaner isn''t free at the time I picked. Could you find me another slot that week?', e.at + interval '2 minutes');
      perform sim.ev(e.at + sim.mins(key || 'own', 15, 90), 'resched', j.id, null, '{"mode":"owner","asked":true}');
      return;
    end if;
  elsif v_mode = 'close' then
    if w - sim.ts(sim.d(), '0') >= make_interval(secs => free_h * 3600) or w <= e.at then return; end if;
    nw := sim.ts(sim.ldate(w) + sim.ui(key || 'd', 2, 5), sim._slot(key || 'slot', p.win));
    perform sim.as_user(j.customer_id, 'reschedule_job (too close)', format('public.reschedule_job(%L, %L::timestamptz, %L::timestamptz)',
           j.id, sim.live(nw), sim.live(nw) + interval '3 hours'), 'Too close to the start%');
    perform sim._msg(j.id, j.customer_id, 'Hi, something came up. Is there any way to move my clean to later this week? The app says it''s too close to change online.', e.at + interval '2 minutes');
    perform sim.ev(e.at + sim.mins(key || 'own', 15, 90), 'resched', j.id, null, '{"mode":"owner","asked":true}');
    return;
  else
    if w <= e.at then return; end if;
    nw := sim.ts(greatest(sim.ldate(w) + sim.ui(key || 'd', 1, 3), sim.d() + 1), (w at time zone sim.tz())::time::interval);
    x := sim._move(j.id, true, sim.live(nw), sim.live(nw) + (j.scheduled_end - j.scheduled_window));
  end if;
  if x is null then return; end if;
  perform sim._settle(j.id, e.at);
  if j.crew_id is not null and (select status from public.jobs where id = j.id) = 'open' then
    -- the owner had to take the cleaner off to move it: somebody else is found for the new time
    perform sim.ev(e.at + sim.mins(key || 'ra', 10, 60), 'dispatch', j.id);
    j.crew_id := null;
  end if;
  if v_mode = 'owner' then
    perform sim._msg(j.id, sim.owner(), case when e.data ? 'asked' then 'No problem, we''ve moved it. You''ll see the new time in the app.'
      else 'Heads up: we had to move your clean. The new time is in the app. Message us if it doesn''t work.' end, e.at + interval '1 minute');
  end if;
  delete from sim.events where job_id = j.id and kind = 'start';
  perform sim.ev(nw + sim.mins(key || 'st', -5, 35), 'start', j.id);
  if j.crew_id is not null and not sim._crew_free(j.crew_id, j.id) then
    perform sim.ev(e.at + sim.mins(key || 'ra', 10, 60), 'reassign', j.id);
  end if;
end $$;

-- A chat message, written the way the chat drawer writes it: a plain INSERT under RLS.
create function sim._msg(p_job uuid, p_from uuid, p_text text, p_t timestamptz) returns void language plpgsql as $$
begin
  if p_from is null or (sim.cap() is not null and p_t > sim.cap()) then return; end if;
  perform sim.try(p_from, 'authenticated', 'message', format('insert into public.messages (job_id, sender_id, content) values (%L, %L, %L)', p_job, p_from, p_text), null, true);
  perform sim._settle(p_job, p_t, 'all', false);
end $$;

create function sim._h_msg(e sim.events) returns void language plpgsql as $$
declare
  j public.jobs; s sim.jobs; v_from uuid; v_text text; key text; v_topic text := e.data ->> 'topic'; i integer;
  -- question, the cleaner's answer, the office's answer when nobody is assigned yet
  ask constant text[] := array[
    'Hi! Is it okay if I''m not home? I can leave a key under the mat.',
    'Quick question: do you bring your own supplies?',
    'Could you start with the kitchen? We have guests coming that evening.',
    'Just checking you have the right address: the entrance is around the back.',
    'We have a cat. She''s shy and will hide, please keep the front door closed.',
    'Is it alright if I work from home in the office while you clean?'];
  answer constant text[] := array[
    'Hi! That works. I''ll lock up and put the key back when I''m done.',
    'Yes, I bring everything. If you prefer a product of your own, just leave it out.',
    'Sure thing, kitchen first.',
    'Got it, thanks. Around the back it is.',
    'No problem, I''ll watch the door. Thanks for the heads up!',
    'Of course. I''ll do the office last so I''m out of your way.'];
  office constant text[] := array[
    'Hi, BrightClean here. That''s fine. We''ll pass it on to your cleaner as soon as one is confirmed.',
    'Hi, BrightClean here. Yes, our cleaners bring all supplies and equipment.',
    'Hi, BrightClean here. Noted: kitchen first. Your cleaner will see this.',
    'Hi, BrightClean here. Thanks, we''ve added that for your cleaner.',
    'Hi, BrightClean here. Thanks for telling us, your cleaner will keep the door closed.',
    'Hi, BrightClean here. Absolutely, that''s no problem.'];
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null then return; end if;
  key := 'job:' || s.seq || ':chat';
  i := sim.ui(key, 1, 6);
  v_from := case e.data ->> 'from' when 'customer' then j.customer_id when 'crew' then coalesce(j.crew_id, sim.owner()) else sim.owner() end;
  v_text := case v_topic
    when 'before' then ask[i]
    when 'before_reply' then case when v_from = sim.owner() then office[i] else answer[i] end
    when 'thanks' then sim.pick(key || 'ty', array['Great, thank you!', 'Thanks so much.', 'Perfect, see you then.'])
    when 'after' then sim.pick(key || 'after', array['The place looks amazing, thank you!', 'Thank you! The bathroom has never been this clean.', 'Really happy with it. See you next time.', 'Thanks, great job on the kitchen.'])
    when 'moved' then 'Hi, BrightClean here. We''re sorry, we had to move your clean to the next available time. It''s updated in the app. Message us if that doesn''t work.'
    else 'Thanks!' end;
  perform sim._msg(j.id, v_from, v_text, e.at);
end $$;

create function sim._h_access(e sim.events) returns void language plpgsql as $$
declare j public.jobs; key text;
begin
  select * into j from public.jobs where id = e.job_id;
  key := 'job:' || (select seq from sim.jobs where job_id = e.job_id) || ':acc';
  if j.id is null or j.status in ('completed', 'cancelled') then return; end if;
  perform sim.as_user(j.customer_id, 'set_job_access', format('public.set_job_access(%L, %L)', j.id,
    sim.pick(key, array['Lockbox on the side gate, code ' || sim.ui(key || 'c', 1000, 9999) || '.', 'Garage keypad ' || sim.ui(key || 'c', 1000, 9999) || ', then the inside door is unlocked.', 'I''ll be home. Ring the bell twice.', 'Key is with the neighbour at number ' || sim.ui(key || 'c', 2, 60) || '.', 'Door code ' || sim.ui(key || 'c', 1000, 9999) || '#. Dog will be in the yard.', 'Front desk has a key under my name.'])));
  perform sim._settle(j.id, e.at, 'all', false);
end $$;

create function sim._h_owner_note(e sim.events) returns void language plpgsql as $$
begin
  if not exists (select 1 from public.jobs where id = e.job_id) then return; end if;
  perform sim.as_owner('set_owner_note', format('public.set_owner_note(%L, %L)', e.job_id,
    sim.pick('job:' || (select seq from sim.jobs where job_id = e.job_id) || ':on', array['Prefers the same cleaner each time.', 'Asked for unscented products.', 'Tight driveway, park on the street.', 'Called to confirm, very friendly.', 'Second booking this month, offer the plan.', 'Has a parrot. Keep windows shut.'])));
  perform sim._settle(e.job_id, e.at, 'all', false);
end $$;

-- The owner tries the payment tools on a clean that is fully paid: all four must say no.
create function sim._h_pay_probe(e sim.events) returns void language plpgsql as $$
begin
  if not exists (select 1 from public.jobs where id = e.job_id and status = 'completed') then return; end if;
  perform sim.as_owner('owner_retry_payment (nothing owed)', format('public.owner_retry_payment(%L)', e.job_id), 'Nothing to retry');
  perform sim.as_owner('owner_mark_paid_offline (nothing owed)', format('public.owner_mark_paid_offline(%L, %L)', e.job_id, 'Paid in cash'), 'Nothing is owed on this clean');
  perform sim.as_owner('owner_resolve_unknown_payment (nothing unknown)', format('public.owner_resolve_unknown_payment(%L, false)', e.job_id), 'Nothing to resolve on this clean');
  perform sim.as_owner('owner_write_off_payment (nothing owed)', format('public.owner_write_off_payment(%L)', gen_random_uuid()), 'Nothing to write off');
  perform sim.as_owner('owner_payment_notes', format('(select count(*) from public.owner_payment_notes(%L))', e.job_id));
end $$;

-- ===== install.sql part 5 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- The clean itself
-- ---------------------------------------------------------------------------------------------
-- After submit_job: the customer's "ready to review" note names the real auto-approval moment,
-- auto_approve_at is parked two days out (the simulator decides when the customer answers or
-- the cron approves; see README), and the review is queued.
create function sim._after_submit(p_job uuid, p_t timestamptz) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; v_hrs integer; t timestamptz; key text; v_class text;
begin
  select * into j from public.jobs where id = p_job; select * into s from sim.jobs where job_id = p_job;
  select auto_approve_hours into v_hrs from public.rate_card where id = 1;
  key := 'job:' || s.seq || ':rv' || coalesce(extract(epoch from s.t_end)::bigint, 0) || ':';
  update public.notifications set body = replace(body, public.notify_when(j.auto_approve_at), public.notify_when(p_t + make_interval(hours => v_hrs)))
  where job_id = p_job and kind = 'review_ready' and created_at = now();
  update public.jobs set auto_approve_at = sim.live(p_t + make_interval(hours => v_hrs)) + interval '2 days' where id = p_job;
  perform sim._settle(p_job, p_t);
  update sim.jobs set t_end = p_t where job_id = p_job;
  v_class := s.review_class;
  if v_class = 'same_day' then
    t := p_t + sim.mins(key || 'same', 15, 300);
    if sim.ldate(t) <> sim.ldate(p_t) or (t at time zone sim.tz())::time > '22:30' then v_class := 'next_morning'; end if;
  end if;
  if v_class = 'next_morning' then
    t := least(sim.ts(sim.ldate(p_t) + 1, sim.tod(key || 'morn', 7, 10.5)), p_t + make_interval(hours => v_hrs) - interval '40 minutes');
  end if;
  if v_class = 'ignore' then
    perform sim.ev(p_t + make_interval(hours => v_hrs) + sim.mins(key || 'auto', 1, 9), 'auto', p_job);
  else
    perform sim.ev(t, 'review', p_job);
  end if;
end $$;

-- Room by room: before photo, checklist, after photo, done. Stops where "now" is on the last day.
create function sim._work(p_job uuid, p_t timestamptz) returns void language plpgsql as $$
declare
  j public.jobs; s sim.jobs; r record; n integer; i integer := 0; v_done integer := 0; per interval; t timestamptz := p_t;
  cap timestamptz := sim.cap(); key text; cps jsonb; x text; dirty text; clean text; t2 timestamptz; v_price numeric;
begin
  select * into j from public.jobs where id = p_job; select * into s from sim.jobs where job_id = p_job;
  key := 'job:' || s.seq || ':w:';
  select count(*) into n from public.job_rooms where job_id = p_job;
  per := make_interval(secs => 60 * greatest(45, least(330, round(j.estimated_duration_mins * 0.5 * (0.85 + 0.3 * sim.u(key || 'dur'))))) / greatest(n, 1));
  if sim.u(key || 'hello') < 0.22 then
    perform sim._msg(p_job, j.crew_id, sim.pick(key || 'hellot', array['Hi! I''ve arrived and I''m getting started.', 'Good morning, just got here. Starting with the kitchen.', 'I''m here! Found the key, thank you.', 'Arrived. I''ll message if I have any questions.']), p_t + interval '1 minute');
  end if;
  for r in select * from public.job_rooms where job_id = p_job order by sort_order, id loop
    i := i + 1;
    exit when cap is not null and t + interval '3 minutes' > cap;
    exit when cap is not null and s.linger and v_done >= greatest(1, floor(n * 0.6));
    dirty := sim.photo(r.room_type, 'dirty'); clean := sim.photo(r.room_type, 'clean');
    perform sim.as_user(j.crew_id, 'crew_update_room (before)', format('public.crew_update_room(%L, %L, null, null)', r.id, dirty));
    if jsonb_array_length(r.checkpoints) > 0 and sim.u(key || 'bp' || i) < 0.35 then
      perform sim.as_user(j.crew_id, 'add_job_photo (before)', format('public.add_job_photo(%L, %L, %L, %L)', r.id, 'before',
        r.checkpoints -> sim.ui(key || 'bpc' || i, 0, jsonb_array_length(r.checkpoints) - 1) ->> 'label', dirty));
    end if;
    perform sim._settle(p_job, t + interval '2 minutes', 'photos');

    if i = 1 and s.scope then
      v_price := round(j.estimated_price * (1.10 + 0.25 * sim.u(key || 'sp')));
      x := sim.as_user(j.crew_id, 'request_scope_adjustment', format('public.request_scope_adjustment(%L, %s, %s, %L)', p_job, v_price,
             j.estimated_duration_mins + sim.ui(key || 'sm', 30, 90),
             sim.pick(key || 'sr', array['Heavy build-up in the oven and on the range hood, needs extra time and degreaser.', 'Pet hair throughout, much more than described.', 'Two extra rooms need doing that weren''t on the booking.', 'Bathroom mould needs a second treatment.', 'Post-renovation dust on every surface.'])));
      if x is not null then
        perform sim._settle(p_job, t + interval '6 minutes');
        t2 := t + interval '6 minutes' + sim.mins(key || 'sa', 4, 25);
        if cap is not null and t2 > cap then exit; end if;   -- still waiting for the customer's answer
        perform sim.as_user(j.customer_id, 'respond_scope_adjustment', format('public.respond_scope_adjustment(%L, %L)', x, s.scope_ok));
        perform sim._settle(p_job, t2);
        if sim.u(key || 'sdbl') < 0.25 then
          perform sim.as_user(j.customer_id, 'respond_scope_adjustment (again)', format('public.respond_scope_adjustment(%L, true)', x), 'This request is no longer open');
        end if;
      end if;
    end if;

    exit when cap is not null and t + per > cap;
    cps := (select coalesce(jsonb_agg(c || '{"done":true}'), '[]'::jsonb) from jsonb_array_elements(r.checkpoints) c);
    perform sim.as_user(j.crew_id, 'crew_update_checkpoints', format('public.crew_update_checkpoints(%L, %L::jsonb)', r.id, cps));
    if jsonb_array_length(r.checkpoints) > 0 and sim.u(key || 'ap' || i) < 0.3 then
      perform sim.as_user(j.crew_id, 'add_job_photo (after)', format('public.add_job_photo(%L, %L, %L, %L)', r.id, 'after',
        r.checkpoints -> sim.ui(key || 'apc' || i, 0, jsonb_array_length(r.checkpoints) - 1) ->> 'label', clean));
    end if;
    if i = n and sim.u(key || 'early') < 0.03 then   -- taps Submit one photo too early
      perform sim.as_user(j.crew_id, 'submit_job (photo missing)', format('public.submit_job(%L)', p_job), 'CS014');
    end if;
    perform sim.as_user(j.crew_id, 'crew_update_room (after)', format('public.crew_update_room(%L, null, %L, true)', r.id, clean));
    t := t + per;
    perform sim._settle(p_job, t, 'photos');
    v_done := v_done + 1;
  end loop;
  update sim.jobs set last_t = greatest(last_t, t) where job_id = p_job;
  if v_done < n or (cap is not null and t > cap) then return; end if;   -- still in progress right now
  if (select status from public.jobs where id = p_job) <> 'in_progress' then return; end if;
  x := sim.as_user(j.crew_id, 'submit_job', format('public.submit_job(%L)', p_job));
  if x is null then return; end if;
  perform sim._after_submit(p_job, t);
end $$;

-- A no-show, as the owner. Since 0.8.1 the app records one only once the arrival window has
-- started (CS013), and it compares the window with the real clock. The simulated day is
-- "today", but when the run happens earlier in the day than the window, that window is still
-- ahead for the app. For this one call the clean is therefore held on the day before (triggers
-- silent) and put back right after; the date the app printed meanwhile is put right as well.
create function sim._no_show(p_job uuid, p_who text) returns text language plpgsql as $$
declare j public.jobs; x text; n integer;
begin
  select * into j from public.jobs where id = p_job;
  n := case when j.scheduled_window > now() then sim.ldate(j.scheduled_window) - sim.today() + 1 else 0 end;
  if n > 0 then
    perform sim._quiet(true);
    update public.jobs set scheduled_window = sim.shift(j.scheduled_window, -n), scheduled_end = sim.shift(j.scheduled_end, -n) where id = p_job;
    perform sim._quiet(false);
  end if;
  x := sim.as_owner('report_no_show (' || p_who || ')', format('public.report_no_show(%L, %L)', p_job, p_who));
  if n > 0 then
    perform sim._quiet(true);
    update public.jobs set scheduled_window = j.scheduled_window, scheduled_end = j.scheduled_end where id = p_job;
    perform sim._quiet(false);
    update public.notifications set body = replace(body, public.notify_when(sim.shift(j.scheduled_window, -n)), public.notify_when(j.scheduled_window))
    where job_id = p_job and created_at = now();
  end if;
  return x;
end $$;

create function sim._h_start(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; w timestamptz; t timestamptz; x text; key text; cap timestamptz := sim.cap();
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null then return; end if;
  key := 'job:' || s.seq || ':s' || e.id || ':';
  w := sim.tru(j.scheduled_window);
  if j.status = 'open' then   -- nobody took it in time
    perform sim._rescue(j.id, greatest(e.at - interval '90 minutes', s.last_t + interval '1 minute'));
    return;
  end if;
  if j.status <> 'accepted' or j.crew_id is null then return; end if;
  if not exists (select 1 from sim.people where uid = j.crew_id) then
    -- A real person (the demo cleaner) took this clean between two calls: it is theirs now.
    perform sim.note('note', 'clean taken by a cleaner outside the simulation', '', 'left alone');
    update sim.jobs set done = true where job_id = j.id;
    delete from sim.events where job_id = j.id;
    return;
  end if;

  if s.outcome = 'noshow_cust' then
    t := w + sim.mins(key || 'ns', 35, 55);
    if cap is not null and t > cap then return; end if;
    perform sim._msg(j.id, j.crew_id, 'Hi, I''m at the door but nobody is answering. I''ll wait a little longer.', w + sim.mins(key || 'nsm', 8, 20));
    x := sim._no_show(j.id, 'customer');
    if x is null then return; end if;
    perform sim._settle(j.id, t);
    perform sim._closed(j.id, t, true);
    return;
  end if;
  if s.outcome = 'noshow_crew' then
    t := w + sim.mins(key || 'ns', 40, 80);
    if cap is not null and t > cap then return; end if;
    perform sim._msg(j.id, j.customer_id, 'Hi, nobody has arrived yet. Is the cleaner still coming?', w + sim.mins(key || 'nsm', 25, 38));
    x := sim._no_show(j.id, 'crew');
    if x is null then return; end if;
    perform sim._settle(j.id, t);
    update sim.jobs set outcome = 'ok', excl = excl || j.crew_id, crew = null where job_id = j.id;
    perform sim._rescue(j.id, t + interval '6 minutes');
    return;
  end if;

  t := greatest(e.at, coalesce((select max(o.t_end) from sim.jobs o
                                where o.crew = j.crew_id and o.job_id <> j.id and sim.ldate(o.t_start) = sim.ldate(e.at)), e.at - interval '1 day') + interval '20 minutes');
  if cap is not null and t > cap then return; end if;
  x := sim.as_user(j.crew_id, 'start_job', format('public.start_job(%L)', j.id));
  if x is null then return; end if;
  perform sim._settle(j.id, t);
  update sim.jobs set t_start = t, crew = j.crew_id where job_id = j.id;
  if sim.u(key || 'late') < 0.012 then
    perform sim.as_user(j.customer_id, 'confirm_cancellation (already started)', format('public.confirm_cancellation(%L, %L, false)', j.id, 'Changed my mind'), 'This clean can no longer be cancelled');
  end if;
  perform sim._work(j.id, t);
end $$;

-- What follows a finished clean in simulated-payments mode.
create function sim._completed(p_job uuid, p_t timestamptz) returns void language plpgsql as $$
begin
  perform sim._settle(p_job, p_t);
  perform sim._closed(p_job, p_t, false);
end $$;

create function sim._h_review(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; x text; key text; flags jsonb; t timestamptz;
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null or j.status <> 'pending_review' then return; end if;
  key := 'job:' || s.seq || ':r' || e.id || ':';
  if s.touchup then
    select jsonb_agg(jsonb_build_object('room_id', r.id, 'note',
             sim.pick(key || r.sort_order, array['Streaks left on the mirror.', 'Floor still looks dusty in the corner.', 'Missed the baseboards.', 'Counter is still sticky near the stove.', 'Tub ring is still there.', 'Crumbs under the cushions.'])))
      into flags
    from (select id, sort_order from public.job_rooms where job_id = j.id
          order by sim.u(key || 'pick' || sort_order) limit 1 + (sim.u(key || 'two') < 0.3)::integer) r;
    perform sim.as_user(j.customer_id, 'review_job (nothing flagged)', format('public.review_job(%L, false, %L::jsonb)', j.id, '[]'), 'Flag at least one room for a touch-up');
    x := sim.as_user(j.customer_id, 'review_job (touch-up)', format('public.review_job(%L, false, %L::jsonb)', j.id, flags));
    if x is null then return; end if;
    perform sim._settle(j.id, e.at);
    update sim.jobs set touchup = false where job_id = j.id;
    t := e.at + sim.mins(key || 'fix', 40, 180);
    if (t at time zone sim.tz())::time > '19:30' or sim.ldate(t) <> sim.ldate(e.at) then
      t := sim.ts(sim.ldate(e.at) + 1, sim.tod(key || 'fixm', 9, 11.5));
    end if;
    perform sim.ev(t, 'touchup_fix', j.id);
    return;
  end if;
  x := sim.as_user(j.customer_id, 'review_job (approve)', format('public.review_job(%L, true, %L::jsonb)', j.id, '[]'));
  if x is null then return; end if;
  if sim.u(key || 'dbl') < 0.02 then
    perform sim.as_user(j.customer_id, 'review_job (twice)', format('public.review_job(%L, true, %L::jsonb)', j.id, '[]'), 'This clean is not waiting for your review');
  end if;
  perform sim._completed(j.id, e.at);
end $$;

create function sim._h_touchup_fix(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; r record; x text; t timestamptz := e.at; n integer := 0;
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null or j.status <> 'touch_up' or j.crew_id is null then return; end if;
  for r in select * from public.job_rooms where job_id = j.id and flagged order by sort_order, id loop
    n := n + 1;
    t := t + sim.mins('job:' || s.seq || ':tf' || n, 8, 22);
    perform sim.as_user(j.crew_id, 'crew_update_room (touch-up)', format('public.crew_update_room(%L, null, %L, true)', r.id,
      sim.photo(r.room_type, 'clean') || '?touchup=' || (extract(epoch from t) * 1000)::bigint));
    perform sim.as_user(j.crew_id, 'add_job_photo (touch-up)', format('public.add_job_photo(%L, %L, null, %L)', r.id, 'after',
      sim.photo(r.room_type, 'clean') || '?touchup=' || (extract(epoch from t) * 1000)::bigint));
    perform sim._settle(j.id, t, 'photos');
  end loop;
  if sim.cap() is not null and t > sim.cap() then return; end if;
  x := sim.as_user(j.crew_id, 'submit_job (touch-up)', format('public.submit_job(%L)', j.id));
  if x is null then return; end if;
  perform sim._after_submit(j.id, t + interval '2 minutes');
end $$;

-- Nobody reviewed it: the 4-hour reminder, then the auto-approval cron, at their real moments.
create function sim._h_auto(e sim.events) returns void language plpgsql as $$
declare j public.jobs; s sim.jobs; v_hrs integer; v_due timestamptz;
begin
  select * into j from public.jobs where id = e.job_id; select * into s from sim.jobs where job_id = e.job_id;
  if j.id is null or j.status <> 'pending_review' then return; end if;
  select auto_approve_hours into v_hrs from public.rate_card where id = 1;
  v_due := s.t_end + make_interval(hours => v_hrs);
  update public.jobs set auto_approve_at = now() + interval '1 hour' where id = j.id;
  perform sim._cron_notify();
  update public.notifications set created_at = v_due - interval '4 hours' + interval '3 minutes',
    delivered_at = v_due - interval '4 hours' + interval '3 minutes 2 seconds',
    body = replace(body, public.notify_when(now() + interval '1 hour'), public.notify_when(v_due))
  where job_id = j.id and kind = 'review_reminder' and created_at = now();
  update public.jobs set auto_approve_at = now() - interval '1 second' where id = j.id;
  perform sim.as_cron('cron auto_approve_due', 'public.auto_approve_due()');
  if (select status from public.jobs where id = j.id) <> 'completed' then
    perform sim.note('error', 'cron auto_approve_due', '', 'a clean past its auto-approve time was not approved');
    return;
  end if;
  perform sim._completed(j.id, e.at);
end $$;

-- ===== install.sql part 6 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------------------------
create function sim._h_signup(e sim.events) returns void language plpgsql as $$
declare p sim.people;
begin
  select * into p from sim.people where uid = e.uid;
  if p.created then return; end if;
  perform sim._create_user(p.uid, e.at);
  if p.kind = 'customer' then
    perform sim.ev(sim.awake(e.at + sim.mins('cust:' || p.n || ':bb', 8, 1500), 'cust:' || p.n || ':bbw'), 'book_baseline', null, p.uid);
    if sim.u('cust:' || p.n || ':np') < 0.1 then
      perform sim.ev(sim.awake(e.at + interval '1 day', 'cust:' || p.n || ':npw'), 'notif_pref', null, p.uid);
    end if;
  else
    perform sim.ev(e.at + sim.mins('crew:' || p.n || ':acc', 4, 12), 'accept_invite', null, p.uid);
  end if;
end $$;

create function sim._h_book_baseline(e sim.events) returns void language plpgsql as $$
declare p sim.people; pr public.profiles; v_try integer; key text; w timestamptz; v_job uuid;
begin
  select * into p from sim.people where uid = e.uid; select * into pr from public.profiles where id = e.uid;
  if pr.id is null or pr.baseline_job_id is not null then return; end if;
  if exists (select 1 from public.jobs where customer_id = e.uid and booking_type = 'baseline_deep' and status not in ('cancelled', 'completed')) then return; end if;
  v_try := (select count(*) from sim.jobs where cust = e.uid) + coalesce((e.data ->> 'retry')::integer, 0);
  key := 'cust:' || p.n || ':bb' || v_try || ':';
  w := sim.ts(sim._pick_day(key || 'day', 2, 9), sim._slot(key || 'slot', p.win));
  if v_try = 0 and p.area <> 'outside' and sim.u(key || 'early') < 0.08 then   -- tries to skip the baseline clean
    perform sim._book(p.uid, 'one_time', 'standard', 'light', sim.live(w), null, key || 'early:', 'New clients start with a baseline Deep Clean%');
  end if;
  v_job := sim._book(p.uid, 'baseline_deep', case when sim.u(key || 'tier') < 0.85 then 'deep' else 'move_out' end, p.cond, sim.live(w), p.plan, key);
  if v_job is null then
    if p.area = 'outside' and not (e.data ? 'retry') and sim.u(key || 'again') < 0.5 then
      perform sim.ev(sim.awake(e.at + sim.mins(key || 'againt', 2000, 7000), key || 'againw'), 'book_baseline', null, p.uid, '{"retry":1}');
    end if;
    return;
  end if;
  perform sim._settle(v_job, e.at);
  perform sim._register(v_job, e.at, false);
end $$;

-- A returning customer books again; the booking after this one is queued at their own rhythm.
create function sim._h_book(e sim.events) returns void language plpgsql as $$
declare
  p sim.people; pr public.profiles; i integer := coalesce((e.data ->> 'i')::integer, 1); key text;
  v_kind text; v_tier text; v_cond text; w timestamptz; wl timestamptz; t timestamptz := e.at; v_job uuid; h numeric; r double precision;
  cap timestamptz := sim.cap();
begin
  select * into p from sim.people where uid = e.uid; select * into pr from public.profiles where id = e.uid;
  if pr.id is null or pr.baseline_job_id is null then return; end if;
  key := 'cust:' || p.n || ':bk' || i || ':';
  perform sim.ev(sim.awake(e.at + make_interval(secs => round(p.every_days * 86400 * (0.7 + 0.7 * sim.u(key || 'next')))), key || 'nextw'),
                 'book', null, p.uid, jsonb_build_object('i', i + 1));
  r := sim.u(key || 'kind');
  if pr.subscription_status = 'active' then
    if pr.clean_credits >= 1 and r < 0.55 then v_kind := 'credit_deep'; v_tier := 'deep';
    elsif r < 0.75 then v_kind := 'subscription_maintenance'; v_tier := 'standard';
    else v_kind := 'one_time'; v_tier := 'deep'; end if;
  else
    v_kind := 'one_time'; v_tier := case when r < 0.70 then 'standard' when r < 0.95 then 'deep' else 'move_out' end;
  end if;
  v_cond := (array['light', 'light', 'moderate', 'moderate', 'heavy'])[sim.ui(key || 'cond', 1, 5)];
  w := sim.ts(sim._pick_day(key || 'day', 2, 12), sim._slot(key || 'slot', p.win));
  wl := sim.live(w);
  if v_kind = 'one_time' and sim.u(key || 'rush') < 0.05 then
    -- An emergency clean takes the next morning window that is still less than 24 hours away
    -- by the real clock (README: rush).
    h := extract(epoch from (now() at time zone sim.tz())::time) / 3600.0;
    if h > 8.1 then
      wl := sim.ts(sim.today() + 1, '8 hours'); t := sim.ts(sim.d(), sim.tod(key || 'rusht', 12, 21));
    elsif h < 7.4 then
      wl := sim.ts(sim.today(), '8 hours'); t := sim.ts(sim.d(), sim.tod(key || 'rusht', 5.5, 7.2));
    end if;
    if cap is not null and t > cap then wl := sim.live(w); t := e.at; end if;
  end if;
  v_job := sim._book(p.uid, v_kind, v_tier, v_cond, wl, null, key);
  if v_job is null then return; end if;
  perform sim._settle(v_job, t);
  perform sim._register(v_job, t, false);
end $$;

create function sim._h_pref(e sim.events) returns void language plpgsql as $$
declare p sim.people; pr public.profiles; x text; v_wd integer;
begin
  select * into p from sim.people where uid = e.uid; select * into pr from public.profiles where id = e.uid;
  if pr.id is null or pr.subscription_status <> 'active' then return; end if;
  if e.kind = 'set_pref' then
    x := sim.as_user(p.uid, 'set_visit_preference', format('public.set_visit_preference(%s::smallint, %L, false)', (p.wd + sim.k()) % 7, p.win));
    if sim.u('cust:' || p.n || ':pz') < 0.18 then
      perform sim.ev(sim.awake(e.at + sim.mins('cust:' || p.n || ':pzt', 36000, 80000), 'cust:' || p.n || ':pzw'), 'pause', null, p.uid);
    end if;
    if sim.u('cust:' || p.n || ':chg') < 0.15 then
      perform sim.ev(sim.awake(e.at + sim.mins('cust:' || p.n || ':chgt', 40000, 100000), 'cust:' || p.n || ':chgw'), 'change_pref', null, p.uid);
    end if;
    if sim.u('cust:' || p.n || ':bad') < 0.2 then
      perform sim.as_user(p.uid, 'set_visit_preference (bad day)', 'public.set_visit_preference(9::smallint, null, false)', 'Choose a day of the week');
    end if;
  elsif e.kind = 'pause' then
    x := sim.as_user(p.uid, 'set_visit_preference (pause)', 'public.set_visit_preference(null, null, true)');
    if x is not null then
      update sim.people set paused = true where uid = p.uid;
      perform sim.ev(sim.awake(e.at + sim.mins('cust:' || p.n || ':upz', 26000, 36000), 'cust:' || p.n || ':upzw'), 'unpause', null, p.uid);
    end if;
  elsif e.kind = 'unpause' then
    x := sim.as_user(p.uid, 'set_visit_preference (resume)', 'public.set_visit_preference(null, null, false)');
    if x is not null then update sim.people set paused = false where uid = p.uid; end if;
  else  -- another day of the week suits better
    v_wd := (p.wd + sim.ui('cust:' || p.n || ':newwd', 1, 6)) % 7;
    x := sim.as_user(p.uid, 'set_visit_preference (change)', format('public.set_visit_preference(%s::smallint, %L, %L)',
           (v_wd + sim.k()) % 7, sim.pick('cust:' || p.n || ':newwin', array['morning', 'midday', 'afternoon']), pr.recurring_paused));
    if x is not null then
      update sim.people set wd = v_wd, win = sim.pick('cust:' || p.n || ':newwin', array['morning', 'midday', 'afternoon']), role_note = 'pref_changed' where uid = p.uid;
    end if;
  end if;
end $$;

create function sim._h_notif_pref(e sim.events) returns void language plpgsql as $$
begin
  -- The notification settings screen writes the profile directly (column grant + RLS).
  perform sim.try(e.uid, 'authenticated', 'profile: email notifications off',
    format('update public.profiles set notify_email = false where id = %L', e.uid), null, true);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Crew: invited, joined, checked
-- ---------------------------------------------------------------------------------------------
create function sim._h_invite(e sim.events) returns void language plpgsql as $$
declare p sim.people; x text; v jsonb;
begin
  select * into p from sim.people where uid = e.uid;
  x := sim.as_owner('invite_crew', format('public.invite_crew(%L, %L)', p.email, p.full_name));
  if x is null then return; end if;
  v := x::jsonb;
  insert into sim.registry values ('crew_invites', v ->> 'id') on conflict do nothing;
  update sim.people set invite_id = (v ->> 'id')::uuid, invite_token = (v ->> 'token')::uuid where uid = p.uid;
  -- What the invite route does next with the service role (the email itself is not sent).
  perform sim.as_service('invite_for_email', format('public.invite_for_email(%L, %L)', sim.owner(), v ->> 'id'));
  perform sim.as_service('invite_mark_emailed', format('public.invite_mark_emailed(%L)', v ->> 'id'));
  update public.crew_invites set created_at = sim.live(e.at), expires_at = sim.live(e.at) + interval '14 days',
    emailed_at = sim.live(e.at) + interval '4 seconds'
  where id = (v ->> 'id')::uuid;
  if p.role_note = 'regular' and not (p.n = 4 and not (e.data ? 'again')) then
    perform sim.ev(sim.awake(e.at + sim.mins('crew:' || p.n || ':su', 20, case when p.n <= 2 then 50 else 3000 end), 'crew:' || p.n || ':suw'), 'signup', null, p.uid);
  end if;
end $$;

create function sim._h_invite_revoke(e sim.events) returns void language plpgsql as $$
declare p sim.people; x text;
begin
  select * into p from sim.people where uid = e.uid;
  if p.invite_id is null then return; end if;
  x := sim.as_owner('revoke_crew_invite', format('public.revoke_crew_invite(%L)', p.invite_id));
  if x is not null then update public.crew_invites set revoked_at = sim.live(e.at) where id = p.invite_id; end if;
end $$;

create function sim._h_invite_probe(e sim.events) returns void language plpgsql as $$
declare p sim.people; x text;
begin
  select * into p from sim.people where uid = e.uid;
  if p.invite_token is null then return; end if;
  x := sim.try(null, 'anon', 'crew_invite_info (expired link)', format('public.crew_invite_info(%L)', p.invite_token));
  if x is not null and ((x::jsonb) ->> 'valid')::boolean then
    perform sim.note('error', 'crew_invite_info', '', 'an invite older than 14 days is still shown as valid');
  end if;
end $$;

create function sim._h_accept_invite(e sim.events) returns void language plpgsql as $$
declare p sim.people; x text; v_other uuid;
begin
  select * into p from sim.people where uid = e.uid;
  if p.invite_token is null or p.joined then return; end if;
  if p.n = 5 then   -- somebody else opens the link first
    select uid into v_other from sim.people where kind = 'customer' and created order by n limit 1;
    if v_other is not null then
      perform sim.as_user(v_other, 'accept_crew_invite (wrong account)', format('public.accept_crew_invite(%L)', p.invite_token), 'Sign in with the invited email address');
    end if;
  end if;
  x := sim.as_user(p.uid, 'accept_crew_invite', format('public.accept_crew_invite(%L)', p.invite_token));
  if x is null then return; end if;
  update public.crew_invites set accepted_at = sim.live(e.at) where id = p.invite_id;
  update sim.people set joined = true where uid = p.uid;
  perform sim.try(p.uid, 'authenticated', 'profile: base location',
    format('update public.profiles set address = %L, lat = %s, lng = %s, crew_radius_miles = %s where id = %L',
           p.address, p.lat, p.lng, (array[15, 20, 25, 30])[sim.ui('crew:' || p.n || ':rad', 1, 4)], p.uid), null, true);
  perform sim.as_user(p.uid, 'set_online', 'public.set_online(true)');
  if p.n <= 2 then
    perform sim.ev(sim.ts(sim.ldate(e.at) + 3, make_interval(hours => 10, mins => p.n * 6)), 'vet', null, p.uid, '{"stage":3}');
  else
    perform sim.ev(sim.ts(sim.ldate(e.at) + 1, sim.tod('crew:' || p.n || ':v1', 10, 15)), 'vet', null, p.uid, '{"stage":1}');
    perform sim.ev(sim.ts(sim.ldate(e.at) + sim.ui('crew:' || p.n || ':v2d', 4, 8), sim.tod('crew:' || p.n || ':v2', 10, 15)), 'vet', null, p.uid, '{"stage":2}');
  end if;
end $$;

create function sim._h_vet(e sim.events) returns void language plpgsql as $$
declare p sim.people; x text; v_stage integer := (e.data ->> 'stage')::integer; v_ins boolean;
begin
  select * into p from sim.people where uid = e.uid;
  if not p.joined then return; end if;
  v_ins := sim.u('crew:' || p.n || ':ins') < 0.75;
  x := sim.as_owner('owner_set_crew_vetting', format('public.owner_set_crew_vetting(%L, true, %L, %L, %L)', p.uid,
         v_stage >= 2, v_stage >= 2 and v_ins,
         case v_stage when 1 then 'ID seen in person. Background check ordered.'
                      else 'Background check clear.' || case when v_ins then ' Insurance certificate on file.' else ' Insurance still to come.' end end));
  if x is not null then update public.crew_vetting set checked_at = e.at where crew_id = p.uid; end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Owner admin
-- ---------------------------------------------------------------------------------------------
create function sim._h_rate(e sim.events) returns void language plpgsql as $$
declare v timestamptz; p jsonb; x text;
begin
  select updated_at into v from public.rate_card where id = 1;
  if (e.data ->> 'step')::integer = 1 then
    p := '{"deep_base": 475, "per_100_sqft": 27, "extra_bathroom": 55}';
    perform sim.as_owner('save_rate_card (stale page)', format('public.save_rate_card(%L::jsonb, %L::timestamptz)', p, v - interval '1 second'), 'Rates changed in another session%');
  else
    p := '{"cleaner_pay_pct": 0.78, "travel_per_mile": 2.25, "rush_pct": 0.3}';
    perform sim.as_owner('save_rate_card (bad value)', format('public.save_rate_card(%L::jsonb, %L::timestamptz)', '{"deposit_pct": 1.5}', v), 'Rate card: deposit_pct must be between%');
  end if;
  x := sim.as_owner('save_rate_card', format('public.save_rate_card(%L::jsonb, %L::timestamptz)', p, v));
  if x is null then return; end if;
  update public.rate_card set updated_at = e.at where id = 1;
  update sim.cfg set sim_rate_card = (select to_jsonb(rc) from public.rate_card rc where rc.id = 1) where id = 1;
end $$;

create function sim._h_hub2(e sim.events) returns void language plpgsql as $$
declare x text;
begin
  x := sim.as_owner('upsert_hub', format('public.upsert_hub(null, %L, %L, %L, %s, %s, %s, true)',
         'Ann Arbor West', 'BrightClean', '2500 Jackson Ave, Ann Arbor, MI', 42.2790, -83.7850, 8));
  if x is null or x = '' then return; end if;
  insert into sim.registry values ('hubs', x) on conflict do nothing;
  update sim.cfg set hub2 = x::uuid where id = 1;
  update public.hubs set created_at = e.at where id = x::uuid;
end $$;

create function sim._h_gate(e sim.events) returns void language plpgsql as $$
begin
  perform sim.as_owner('owner_set_require_vetting', format('public.owner_set_require_vetting(%L)', (e.data ->> 'on')::boolean));
  perform sim.as_owner('list_crew', '(public.list_crew() ->> ''require_vetting'')');
end $$;

-- The owner lets a cleaner go: their upcoming cleans are handed to others first.
create function sim._h_deactivate(e sim.events) returns void language plpgsql as $$
declare r record; c uuid; x text;
begin
  if not exists (select 1 from public.profiles where id = e.uid and role = 'crew' and crew_active) then return; end if;
  for r in select j.id from public.jobs j join sim.jobs s on s.job_id = j.id
           where j.crew_id = e.uid and j.status = 'accepted' order by j.scheduled_window, s.seq loop
    c := sim._pick_crew(r.id, array[e.uid]);
    if c is not null then
      x := sim.as_owner('assign_job (reassign)', format('public.assign_job(%L, %L)', r.id, c));
      if x is not null then update sim.jobs set crew = c, excl = excl || e.uid where job_id = r.id; end if;
    else
      x := sim.as_owner('assign_job (unassign)', format('public.assign_job(%L, null)', r.id));
      if x is not null then
        update sim.jobs set crew = null, excl = excl || e.uid where job_id = r.id;
        perform sim.ev(e.at + interval '2 hours', 'dispatch', r.id);
      end if;
    end if;
    perform sim._settle(r.id, e.at);
  end loop;
  x := sim.as_owner('set_crew_active', format('public.set_crew_active(%L, false)', e.uid));
  if x is null then return; end if;
  update sim.people set role_note = 'deactivated' where uid = e.uid;
  perform sim.ev(e.at + interval '26 hours', 'deact_probe', null, e.uid);
end $$;

create function sim._h_deact_probe(e sim.events) returns void language plpgsql as $$
declare v_job uuid;
begin
  select j.id into v_job from public.jobs j join sim.jobs s on s.job_id = j.id where j.status = 'open' order by s.seq limit 1;
  perform sim.as_user(e.uid, 'set_online (deactivated)', 'public.set_online(true)', 'Your crew account is not active');
  if v_job is not null then
    perform sim.as_user(e.uid, 'accept_job (deactivated)', format('public.accept_job(%L)', v_job), 'Only crews can accept jobs');
    perform sim.as_owner('assign_job (deactivated)', format('public.assign_job(%L, %L)', v_job, e.uid), 'Choose an active crew member');
  end if;
end $$;

-- Things people try that the app must refuse, and one look through RLS.
create function sim._h_probe(e sim.events) returns void language plpgsql as $$
declare a uuid; b uuid; c uuid; v_job uuid; x text; v_n bigint;
begin
  select cust into a from sim.jobs order by seq limit 1;
  select cust into b from sim.jobs where cust <> a order by seq limit 1;
  select uid into c from sim.people where kind = 'crew' and joined order by n limit 1;
  select job_id into v_job from sim.jobs where cust = b order by seq limit 1;
  if a is null or b is null or c is null
     or not exists (select 1 from public.jobs j join sim.jobs s on s.job_id = j.id where j.status = 'completed') then
    if coalesce((e.data ->> 'try')::integer, 0) < 40 then   -- too early: come back tomorrow
      perform sim.ev(e.at + interval '1 day', 'probe', null, null, jsonb_build_object('try', coalesce((e.data ->> 'try')::integer, 0) + 1));
    end if;
    return;
  end if;
  perform sim.as_user(a, 'owner_overview (customer)', 'public.owner_overview()', 'Owners only');
  perform sim.as_user(a, 'assign_job (customer)', format('public.assign_job(%L, %L)', v_job, c), 'Owners only');
  perform sim.as_user(a, 'review_job (someone else''s clean)', format('public.review_job(%L, true, %L::jsonb)', v_job, '[]'), 'Not your job');
  perform sim.as_user(a, 'confirm_cancellation (someone else''s clean)', format('public.confirm_cancellation(%L, %L, true)', v_job, 'x'), 'Not your job');
  perform sim.as_user(a, 'accept_job (customer)', format('public.accept_job(%L)', v_job), 'Only crews can accept jobs');
  perform sim.as_user(c, 'invite_crew (cleaner)', format('public.invite_crew(%L, %L)', 'friend@example.com', 'A Friend'), 'Owners only');
  perform sim.as_owner('invite_crew (bad email)', format('public.invite_crew(%L, %L)', 'not-an-email', 'Nobody'), 'Enter a valid email address');
  perform sim.as_owner('report_no_show (not assigned)', format('public.report_no_show(%L, %L)',
    (select j.id from public.jobs j join sim.jobs s on s.job_id = j.id where j.status = 'completed' order by s.seq limit 1), 'crew'),
    'A crew no-show can only be reported%');
  -- The read helpers the screens use, as the people who use them.
  perform sim.as_user(a, 'job_people', format('(select count(*) from public.job_people(%L))', (select job_id from sim.jobs where cust = a order by seq limit 1)));
  perform sim.as_user(a, 'job_cleaner_badges', format('public.job_cleaner_badges(%L)', (select job_id from sim.jobs where cust = a order by seq limit 1)));
  perform sim.as_user(c, 'people_names', format('(select count(*) from public.people_names(array[%L, %L]::uuid[]))', a, b));
  perform sim.as_owner('list_assignable_crew', '(select count(*) from public.list_assignable_crew())');
  perform sim.as_owner('list_crew', '(jsonb_array_length(public.list_crew() -> ''members''))');
  perform sim.as_owner('owner_overview', '(public.owner_overview() ->> ''subscribers'')');
  perform sim.as_owner('quote_job (owner preview)', format('(public.quote_job(%L, %L, 1800, 3, 2, %L::text[], %L, 42.25, -83.62, null, %L) ->> ''total'')', 'baseline_deep', 'deep', '{carpet}', 'moderate', 'plus'));
  if current_setting('sim.roles', true) = '1' then
    perform sim.as_user(a, 'cancel_job (not callable from the app)', format('public.cancel_job(%L)', v_job), '42501');
    perform sim.as_user(a, 'finalize_job (not callable from the app)', format('public.finalize_job(%L)', v_job), '42501');
    perform sim.try(null, 'anon', 'owner_overview (signed out)', 'public.owner_overview()', '42501');
    perform sim.try(a, 'authenticated', 'direct write to jobs', format('update public.jobs set estimated_price = 1 where id = %L', v_job), '42501', true);
    -- RLS: a customer sees only their own cleans, a cleaner never sees entry notes of other jobs.
    x := sim.as_user(a, 'RLS: jobs', '(select count(*) from public.jobs)');
    select count(*) into v_n from public.jobs where customer_id = a;
    if x is distinct from v_n::text then perform sim.note('error', 'RLS: jobs', '', format('customer sees %s jobs, owns %s', x, v_n)); end if;
    x := sim.as_user(a, 'RLS: profiles', '(select count(*) from public.profiles)');
    if x is distinct from '1' then perform sim.note('error', 'RLS: profiles', '', format('customer sees %s profiles', x)); end if;
    x := sim.as_user(a, 'RLS: crew_vetting', '(select count(*) from public.crew_vetting)');
    if x is distinct from '0' then perform sim.note('error', 'RLS: crew_vetting', '', format('customer sees %s vetting rows', x)); end if;
    x := sim.as_user(c, 'RLS: job_owner_notes', '(select count(*) from public.job_owner_notes)');
    if x is distinct from '0' then perform sim.note('error', 'RLS: job_owner_notes', '', format('cleaner sees %s owner notes', x)); end if;
  end if;
end $$;

-- Rules that came out of the first runs of this simulator (FINDINGS.md 2 to 4, enforced since
-- migration 20261204000023), each tried for real and rolled back at once so nothing of it
-- stays. p_steps is a list of (user, call) pairs run in order. With p_expect the last call must
-- be refused with that code (logged as a 'refusal', or as an 'error' if it went through);
-- without it the outcome is only recorded, as an 'observation'.
create function sim._rolled_back(p_label text, p_expect text, p_steps text[]) returns void language plpgsql as $$
declare i integer; v_state text; v_msg text;
begin
  begin
    for i in 1 .. cardinality(p_steps) / 2 loop
      perform set_config('request.jwt.claims', jsonb_build_object('sub', p_steps[2 * i - 1], 'role', 'authenticated')::text, true);
      execute 'select ' || p_steps[2 * i];
    end loop;
    raise exception 'sim-rollback';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
  end;
  perform set_config('request.jwt.claims', '', true);
  if v_msg = 'sim-rollback' then
    if p_expect is null then perform sim.note('observation', p_label, '', 'accepted');
    else perform sim.note('error', p_label, 'OK', 'expected to be refused (' || p_expect || ') but it succeeded');
    end if;
  elsif p_expect is null then perform sim.note('observation', p_label, v_state, 'refused: ' || v_msg);
  elsif v_state = p_expect then perform sim.note('refusal', p_label, v_state, v_msg);
  else perform sim.note('error', p_label, v_state, v_msg);
  end if;
end $$;

create function sim._h_observe(e sim.events) returns void language plpgsql as $$
declare a public.jobs; b public.jobs; v_after text; v_both text; v_owner text := sim.owner()::text;
begin
  select j.* into a from public.jobs j join sim.jobs s on s.job_id = j.id
  where j.status = 'accepted' and j.scheduled_window > now() + interval '2 days' order by s.seq limit 1;
  select j.* into b from public.jobs j join sim.jobs s on s.job_id = j.id
  where j.status = 'open' and j.scheduled_window > now() + interval '1 day' and j.id <> a.id order by s.seq limit 1;
  if (a.id is null or b.id is null) and coalesce((e.data ->> 'try')::integer, 0) < 20 then   -- wait for a day with both
    perform sim.ev(e.at + interval '1 day', 'observe', null, null, jsonb_build_object('try', coalesce((e.data ->> 'try')::integer, 0) + 1));
    return;
  end if;
  if a.id is null then return; end if;
  if b.id is not null then
    -- 1. one cleaner, two cleans in the same arrival window: by claiming, by the owner's assignment,
    --    and by moving an assigned clean onto the other one
    perform sim._rolled_back('accept_job (already has a clean in that window)', 'CS012', array[
      v_owner, format('public.reschedule_job(%L, %L, %L)', b.id, a.scheduled_window, a.scheduled_end),
      a.crew_id::text, format('public.accept_job(%L)', b.id)]);
    perform sim._rolled_back('assign_job (cleaner already has a clean in that window)', 'CS012', array[
      v_owner, format('public.reschedule_job(%L, %L, %L)', b.id, a.scheduled_window + interval '1 hour', a.scheduled_end + interval '1 hour'),
      v_owner, format('public.assign_job(%L, %L)', b.id, a.crew_id)]);
    perform sim._rolled_back('reschedule_job (onto another clean of the same cleaner)', 'CS012', array[
      v_owner, format('public.reschedule_job(%L, %L, %L)', b.id, a.scheduled_window + interval '1 day', a.scheduled_end + interval '1 day'),
      v_owner, format('public.assign_job(%L, %L)', b.id, a.crew_id),
      v_owner, format('public.reschedule_job(%L, %L, %L)', b.id, a.scheduled_window - interval '30 minutes', a.scheduled_end - interval '30 minutes')]);
  end if;
  -- 2. a no-show recorded days before the clean
  perform sim._rolled_back('report_no_show (customer, before the arrival window)', 'CS013', array[
    v_owner, format('public.report_no_show(%L, %L)', a.id, 'customer')]);
  perform sim._rolled_back('report_no_show (crew, before the arrival window)', 'CS013', array[
    v_owner, format('public.report_no_show(%L, %L)', a.id, 'crew')]);
  -- 3. a clean submitted with After photos only
  select string_agg(format('public.crew_update_room(%L, null, %L, true)', r.id, sim.photo(r.room_type, 'clean')), ', '),
         string_agg(format('public.crew_update_room(%L, %L, %L, true)', r.id, sim.photo(r.room_type, 'dirty'), sim.photo(r.room_type, 'clean')), ', ')
    into v_after, v_both
  from public.job_rooms r where r.job_id = a.id;
  perform sim._rolled_back('submit_job (After photos only)', 'CS014', array[
    a.crew_id::text, format('public.start_job(%L)', a.id), a.crew_id::text, v_after, a.crew_id::text, format('public.submit_job(%L)', a.id)]);
  -- Still allowed, and only recorded: both photos in every room, nothing ticked on the checklist.
  perform sim._rolled_back('submit with every photo but nothing ticked on the checklist', null, array[
    a.crew_id::text, format('public.start_job(%L)', a.id), a.crew_id::text, v_both, a.crew_id::text, format('public.submit_job(%L)', a.id)]);
end $$;

create function sim._handle(e sim.events) returns void language plpgsql as $$
begin
  case e.kind
    when 'signup' then perform sim._h_signup(e);
    when 'book_baseline' then perform sim._h_book_baseline(e);
    when 'book' then perform sim._h_book(e);
    when 'set_pref', 'pause', 'unpause', 'change_pref' then perform sim._h_pref(e);
    when 'notif_pref' then perform sim._h_notif_pref(e);
    when 'invite' then perform sim._h_invite(e);
    when 'invite_revoke' then perform sim._h_invite_revoke(e);
    when 'invite_probe' then perform sim._h_invite_probe(e);
    when 'accept_invite' then perform sim._h_accept_invite(e);
    when 'vet' then perform sim._h_vet(e);
    when 'rate' then perform sim._h_rate(e);
    when 'hub2' then perform sim._h_hub2(e);
    when 'gate' then perform sim._h_gate(e);
    when 'deactivate' then perform sim._h_deactivate(e);
    when 'deact_probe' then perform sim._h_deact_probe(e);
    when 'probe' then perform sim._h_probe(e);
    when 'observe' then perform sim._h_observe(e);
    when 'dispatch' then perform sim._h_dispatch(e);
    when 'handback' then perform sim._h_handback(e);
    when 'reassign' then perform sim._h_reassign(e);
    when 'cancel' then perform sim._h_cancel(e);
    when 'owner_cancel' then perform sim._h_owner_cancel(e);
    when 'resched' then perform sim._h_resched(e);
    when 'start' then perform sim._h_start(e);
    when 'review' then perform sim._h_review(e);
    when 'touchup_fix' then perform sim._h_touchup_fix(e);
    when 'auto' then perform sim._h_auto(e);
    when 'msg' then perform sim._h_msg(e);
    when 'access' then perform sim._h_access(e);
    when 'owner_note' then perform sim._h_owner_note(e);
    when 'pay_probe' then perform sim._h_pay_probe(e);
    else perform sim.note('error', 'simulator', '', 'unknown event ' || e.kind);
  end case;
end $$;

-- ===== install.sql part 7 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- The day
-- ---------------------------------------------------------------------------------------------
-- pg_cron's daily generate_recurring_visits() (15:00 UTC), then the new visits adopted.
create function sim._recurring(p_t timestamptz) returns void language plpgsql as $$
declare r record; held uuid[] := '{}'; u uuid; v_w timestamptz;
begin
  -- Whether a visit later *today* still counts as "upcoming" depends on the real time of day
  -- this runs at. To keep the outcome the same at any hour, members with a visit today sit
  -- this run out (a pause through the app's own function, lifted right after): their next
  -- visit is booked tomorrow.
  for r in
    select p.uid from sim.people p join public.profiles pr on pr.id = p.uid
    where p.kind = 'customer' and p.created and not p.paused
      and pr.subscription_status = 'active' and not pr.recurring_paused and pr.visit_weekday is not null
      and exists (select 1 from public.jobs j where j.customer_id = p.uid and j.booking_type = 'subscription_maintenance'
                    and j.status not in ('cancelled', 'completed') and sim.ldate(j.scheduled_window) = sim.today())
    order by p.n
  loop
    if sim.as_user(r.uid, 'set_visit_preference (hold)', 'public.set_visit_preference(null, null, true)') is not null then
      held := held || r.uid;
    end if;
  end loop;
  if sim.dayno() % 30 = 15 then   -- now and then the owner presses "book due visits now" instead
    perform sim.as_owner('generate_recurring_now', 'public.generate_recurring_now()');
  else
    perform sim.as_cron('cron generate_recurring_visits', 'public.generate_recurring_visits()');
  end if;
  foreach u in array held loop
    perform sim.as_user(u, 'set_visit_preference (hold)', 'public.set_visit_preference(null, null, false)');
  end loop;
  for r in
    select j.id from public.jobs j join sim.people p on p.uid = j.customer_id
    where j.auto_generated and not exists (select 1 from sim.jobs s where s.job_id = j.id)
    order by p.n, j.scheduled_window
  loop
    select scheduled_window into v_w from public.jobs where id = r.id;
    update public.job_rooms set created_at = p_t where job_id = r.id;
    update public.payments set created_at = p_t, updated_at = p_t where job_id = r.id;
    update public.notifications set created_at = p_t + interval '1 second', delivered_at = p_t + interval '3 seconds',
      body = replace(body, public.notify_when(v_w), public.notify_when(sim.tru(v_w)))
    where job_id = r.id;
    update public.jobs set created_at = sim.live(p_t) where id = r.id;
    perform sim._register(r.id, p_t, true);
  end loop;
end $$;

-- People open the app and their bell: read through the app's function, at an evening hour.
create function sim._read_bells() returns void language plpgsql as $$
declare r record; ids uuid[]; d date := sim.d();
begin
  for r in
    select p.uid, p.kind, p.n from sim.people p
    where p.created and exists (select 1 from public.notifications n where n.user_id = p.uid and n.read_at is null)
    order by p.kind, p.n
  loop
    if sim.u('read:' || sim.dayno() || ':' || r.kind || r.n) < 0.6 then
      perform sim.as_user(r.uid, 'mark_notifications_read', 'public.mark_notifications_read()');
      update public.notifications set read_at = greatest(created_at + interval '1 minute', sim.ts(d, sim.tod('readt:' || sim.dayno() || r.kind || r.n, 19, 22.5)))
      where user_id = r.uid and read_at = now();
    end if;
  end loop;
  -- The owner reads what came in about simulated cleans (never the demo's own notifications).
  select array_agg(n.id) into ids from public.notifications n
  where n.user_id = sim.owner() and n.read_at is null and n.created_at < sim.ts(d, '17 hours')
    and n.job_id in (select job_id from sim.jobs);
  if ids is not null and sim.u('read:' || sim.dayno() || ':owner') < 0.85 then
    perform sim.as_owner('mark_notifications_read (chosen)', format('public.mark_notifications_read(%L::uuid[])', ids));
    update public.notifications set read_at = greatest(created_at + interval '1 minute', sim.ts(d, sim.tod('readt:' || sim.dayno() || 'owner', 17, 18.5)))
    where user_id = sim.owner() and read_at = now();
  end if;
end $$;

create function sim._events_until(p_until timestamptz) returns integer language plpgsql as $$
declare e sim.events; n integer := 0;
begin
  loop
    select * into e from sim.events where at <= p_until order by at, id limit 1;
    exit when not found;
    delete from sim.events where id = e.id;
    perform set_config('sim.now', e.at::text, true);
    perform sim._handle(e);
    n := n + 1;
    if n > 20000 then raise exception 'sim: runaway event loop on day %', sim.dayno(); end if;
  end loop;
  return n;
end $$;

-- One simulated day. p_cap: the real "now" on the last day (nothing later than it happens).
create function sim._day(p_cap timestamptz default null) returns void language plpgsql as $$
declare
  d date := sim.d(); n bigint;
  v_end timestamptz := sim.ts(d + 1, '0') - interval '1 microsecond';
  v_cron timestamptz := (d::text || ' 15:00:00+00')::timestamptz;
begin
  perform set_config('sim.cap', coalesce(p_cap::text, ''), true);
  perform sim._cron_notify();
  perform sim._events_until(least(v_cron, coalesce(p_cap, v_cron)));
  if p_cap is null or p_cap >= v_cron then
    perform sim._recurring(v_cron);
  end if;
  perform sim._events_until(least(v_end, coalesce(p_cap, v_end)));
  perform sim._cron_notify();
  if p_cap is null then perform sim._read_bells(); end if;
  -- Nothing the day wrote may keep the transaction's timestamp.
  update public.notifications nt set created_at = least(sim.ts(d, '12 hours'), coalesce(p_cap, 'infinity')),
    delivered_at = least(sim.ts(d, '12 hours'), coalesce(p_cap, 'infinity')) + interval '2 seconds'
  where nt.delivered_at is null and nt.created_at = now()
    and (nt.job_id in (select job_id from sim.jobs) or nt.user_id in (select uid from sim.people));
  get diagnostics n = row_count;
  if n > 0 then perform sim.note('note', 'notifications stamped at noon', '', 'written outside a tracked action', n::text); end if;
end $$;

create function sim._advance(p_max integer) returns integer language plpgsql as $$
declare c sim.cfg; i integer := 0; v_last integer;
begin
  select * into c from sim.cfg where id = 1;
  v_last := sim.today() - c.start_date;   -- today's index: whole days are simulated up to yesterday
  while i < p_max and c.day < v_last loop
    perform sim._frame(c.start_date + c.day, c.frame_date, c.day);
    perform sim._day(null);
    perform sim._quiet(true);
    perform sim._freeze();
    perform sim._shift_live(-1);
    perform sim._quiet(false);
    c.day := c.day + 1; i := i + 1;
    update sim.cfg set day = c.day where id = 1;
    perform sim._frame(c.start_date + c.day, c.frame_date, c.day);
  end loop;
  return i;
end $$;

create function sim.run_days(n integer default 10) returns jsonb language plpgsql as $$
declare c sim.cfg; t0 timestamptz := clock_timestamp(); v_done integer; v_ms numeric; v_left integer;
begin
  c := sim._begin();
  if c.finished then raise exception 'sim: the simulation is finished. Run select sim.teardown(); to start over.'; end if;
  v_done := sim._advance(greatest(n, 0));
  v_ms := round(extract(epoch from clock_timestamp() - t0) * 1000);
  v_left := (sim.today() - c.start_date) - (c.day + v_done);
  insert into sim.timing (call, days, first_day, ms) values ('run_days', v_done, c.day, v_ms);
  return jsonb_build_object('days_simulated', v_done, 'from_day', c.day, 'through', c.start_date + c.day + v_done - 1,
    'days_left_before_today', v_left, 'ms', v_ms,
    'jobs', (select count(*) from sim.jobs),
    'unexpected_errors', (select coalesce(sum(l.n), 0) from sim.log l where l.kind = 'error'),
    'next', case when v_left > 0 then 'select sim.run_days(10);' else 'select sim.finish();' end);
end $$;

-- Today, up to this minute; then the frame is final (every timestamp is its true one).
create function sim.finish() returns jsonb language plpgsql as $$
declare
  c sim.cfg; t0 timestamptz := clock_timestamp(); v_ms numeric; v_left integer; r record; n integer; x text; t timestamptz;
  v_hrs integer; v_busy uuid[] := '{}';
begin
  c := sim._begin();
  if c.finished then raise exception 'sim: already finished'; end if;
  v_left := (sim.today() - c.start_date) - c.day;
  if v_left > 3 then
    raise exception 'sim: % days are still to be simulated. Keep calling select sim.run_days(10); first.', v_left;
  end if;
  perform sim._advance(v_left);
  select * into c from sim.cfg where id = 1;
  perform sim._frame(c.start_date + c.day, c.frame_date, c.day);
  if sim.k() <> 0 then raise exception 'sim: internal error, the frame is not at today (k = %)', sim.k(); end if;
  -- Two of today's cleans (each the last one of its cleaner's day, already under way by now)
  -- are still being worked on when the simulation stops.
  update sim.jobs s set linger = true
  where s.job_id in (
    select q.job_id from (
      select s2.job_id, row_number() over (order by e.at desc, s2.seq) rn
      from sim.jobs s2 join public.jobs j on j.id = s2.job_id
      join sim.events e on e.job_id = s2.job_id and e.kind = 'start'
      where j.status = 'accepted' and s2.outcome = 'ok' and not s2.scope
        and e.at >= sim.ts(sim.d(), '0') and e.at <= now() - interval '15 minutes'
        and not exists (select 1 from sim.events e2 join sim.jobs s3 on s3.job_id = e2.job_id
                        where e2.kind = 'start' and s3.crew = s2.crew and e2.at > e.at and e2.at < sim.ts(sim.d() + 1, '0'))
    ) q where q.rn <= 2);
  perform sim._day(now());

  -- The present: make sure there is work in progress and a walk-through waiting, whatever
  -- hour this runs at.
  select array_agg(distinct crew_id) into v_busy from public.jobs j join sim.jobs s on s.job_id = j.id where j.status = 'in_progress';
  v_busy := coalesce(v_busy, '{}');
  select count(*) into n from public.jobs j join sim.jobs s on s.job_id = j.id where j.status = 'in_progress';
  for r in
    select j.id, j.crew_id, s.seq from public.jobs j join sim.jobs s on s.job_id = j.id
    where j.status = 'accepted' and j.crew_id is not null and s.outcome = 'ok' and j.scheduled_window > now() - interval '12 hours'
    order by abs(extract(epoch from (j.scheduled_window - now()))), s.seq
  loop
    exit when n >= 2;
    continue when r.crew_id = any (v_busy);
    t := now() - sim.mins('job:' || r.seq || ':nowstart', 18, 50);
    x := sim.as_user(r.crew_id, 'start_job', format('public.start_job(%L)', r.id));
    continue when x is null;
    perform sim._settle(r.id, t);
    update sim.jobs set t_start = t, crew = r.crew_id where job_id = r.id;
    delete from sim.events where job_id = r.id and kind = 'start';
    perform sim._work(r.id, t);
    v_busy := v_busy || r.crew_id; n := n + 1;
  end loop;
  select count(*) into n from public.jobs j join sim.jobs s on s.job_id = j.id where j.status = 'pending_review';
  for r in
    select j.id, j.crew_id, s.seq from public.jobs j join sim.jobs s on s.job_id = j.id
    where j.status = 'accepted' and j.crew_id is not null and s.outcome = 'ok' and j.scheduled_window > now() - interval '12 hours'
    order by abs(extract(epoch from (j.scheduled_window - now()))), s.seq
  loop
    exit when n >= 2;
    continue when r.crew_id = any (v_busy);
    t := now() - interval '6 hours 10 minutes' + sim.mins('job:' || r.seq || ':nowdone', 0, 20);
    x := sim.as_user(r.crew_id, 'start_job', format('public.start_job(%L)', r.id));
    continue when x is null;
    perform sim._settle(r.id, t);
    update sim.jobs set t_start = t, crew = r.crew_id, scope = false where job_id = r.id;
    delete from sim.events where job_id = r.id and kind = 'start';
    perform sim._work(r.id, t);
    v_busy := v_busy || r.crew_id; n := n + 1;
  end loop;

  -- Waiting walk-throughs get their real auto-approval time back (it was parked, see README).
  select auto_approve_hours into v_hrs from public.rate_card where id = 1;
  update public.jobs j set auto_approve_at = greatest(s.t_end + make_interval(hours => v_hrs), now() + interval '20 minutes')
  from sim.jobs s where s.job_id = j.id and j.status = 'pending_review';
  perform sim._quiet(true);
  perform sim._shift_live(0);   -- updated_at := the last thing that happened to each job
  perform sim._quiet(false);
  update sim.cfg set finished = true, finished_at = now() where id = 1;
  v_ms := round(extract(epoch from clock_timestamp() - t0) * 1000);
  insert into sim.timing (call, days, first_day, ms) values ('finish', v_left + 1, c.day - v_left, v_ms);
  return jsonb_build_object('finished', true, 'today', sim.today(), 'ms', v_ms,
    'jobs_by_status', (select jsonb_object_agg(q.status, q.cnt) from (select j.status, count(*) cnt from public.jobs j join sim.jobs s on s.job_id = j.id group by 1) q),
    'unexpected_errors', (select coalesce(sum(l.n), 0) from sim.log l where l.kind = 'error'),
    'expected_refusals', (select coalesce(sum(l.n), 0) from sim.log l where l.kind = 'refusal'),
    'next', 'select * from sim.check();');
end $$;

-- ===== install.sql part 8 of 8 =====

-- ---------------------------------------------------------------------------------------------
-- check: invariants over the simulated data (read-only)
-- ---------------------------------------------------------------------------------------------
create function sim.check() returns table (name text, ok boolean, detail text) language plpgsql as $$
declare
  c sim.cfg; n bigint; m bigint; v text; o jsonb; e jsonb; s record; v_owner uuid; v_prev text;
  demo_ids constant uuid[] := array['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555',
    '66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777']::uuid[];
begin
  perform sim.guard();
  select * into c from sim.cfg where id = 1;
  select live, payments_mode into s from public.app_settings where id = 1;
  return query select 'demo database (live = false, simulated payments)'::text, s.live is false and s.payments_mode = 'simulated',
    format('live=%s payments_mode=%s', s.live, s.payments_mode);
  if c.id is null then
    return query select 'simulation present'::text, false, 'no simulation is set up'::text;
    return;
  end if;
  return query select 'simulation finished, every timestamp is its true one'::text,
    c.finished and c.frame_date = c.start_date + c.day,
    format('finished=%s, simulated %s .. %s (%s days), seed %s', c.finished, c.start_date, c.start_date + c.day, c.day, c.seed);

  select coalesce(sum(l.n), 0), string_agg(l.label || ': ' || l.msg || ' (x' || l.n || ')', ' | ' order by l.n desc) into n, v from sim.log l where l.kind = 'error';
  return query select 'no unexpected app errors during the run'::text, n = 0, coalesce(left(v, 900), 'none');
  select coalesce(sum(l.n), 0), count(*) into n, m from sim.log l where l.kind = 'refusal';
  return query select 'expected refusals were refused'::text, m >= 15, format('%s refusals across %s different rules (see sim.log)', n, m);
  select count(distinct l.sqlstate) into m from sim.log l where l.kind = 'refusal' and l.sqlstate in ('CS012', 'CS013', 'CS014');
  return query select 'the 0.8.1 rules were met and refused: overlap (CS012), early no-show (CS013), missing photo (CS014)'::text,
    m = 3 or c.day < 100,   -- the probes run on day 75 (or the first day after it that has the cleans for them)
    coalesce((select string_agg(l.sqlstate || ' x' || l.t, ', ' order by l.sqlstate)
              from (select g.sqlstate, sum(g.n) as t from sim.log g where g.kind = 'refusal' and g.sqlstate in ('CS012', 'CS013', 'CS014') group by 1) l), 'none yet');

  -- Rooms, photos, checklists
  select count(*) into n from public.job_rooms r join public.jobs j on j.id = r.job_id join sim.jobs sj on sj.job_id = j.id
  where j.status = 'completed'
    and (r.crew_before_photo_url is null or r.crew_after_photo_url is null or not r.is_completed or r.flagged
         or exists (select 1 from jsonb_array_elements(r.checkpoints) cp where (cp ->> 'done')::boolean is not true));
  select count(*) into m from public.job_rooms r join public.jobs j on j.id = r.job_id join sim.jobs sj on sj.job_id = j.id where j.status = 'completed';
  return query select 'completed cleans: every room has before + after photo and a finished checklist'::text, n = 0, format('%s of %s rooms incomplete', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where not exists (select 1 from public.job_rooms r where r.job_id = j.id);
  select count(*) into m from public.job_rooms r join sim.jobs sj on sj.job_id = r.job_id
  where r.customer_photo_url is null or r.customer_photo_url not like '/demo/rooms/%.svg%';
  return query select 'every clean has rooms, every room a customer photo that renders'::text, n = 0 and m = 0, format('%s jobs without rooms, %s rooms without a demo photo', n, m);

  -- Money
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.status = 'completed'
    and (select coalesce(sum(p.amount), 0) from public.payments p where p.job_id = j.id and p.kind in ('deposit', 'balance') and p.status = 'succeeded')
        is distinct from j.estimated_price;
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where (select count(*) from public.payments p where p.job_id = j.id and p.kind = 'deposit' and p.amount = j.deposit_amount) <> 1;
  return query select 'completed cleans: deposit + balance = price; every clean has exactly one deposit'::text, n = 0 and m = 0,
    format('%s completed cleans do not add up, %s cleans without exactly one deposit row', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.status = 'cancelled'
    and ((select count(*) from public.payments p where p.job_id = j.id and p.kind in ('refund', 'forfeit')) <> 1
      or not exists (select 1 from public.payments p where p.job_id = j.id
                     and ((p.kind = 'refund' and p.amount = -j.deposit_amount) or (p.kind = 'forfeit' and p.amount = j.deposit_amount)))
      or exists (select 1 from public.payments p where p.job_id = j.id and p.kind = 'balance'));
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.status not in ('cancelled', 'completed')
    and exists (select 1 from public.payments p where p.job_id = j.id and p.kind <> 'deposit');
  return query select 'cancelled cleans: one refund or forfeit equal to the deposit; unfinished cleans: deposit only'::text, n = 0 and m = 0,
    format('%s cancelled cleans wrong, %s unfinished cleans with extra payments', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where abs(j.estimated_price - (j.clean_subtotal + j.rush_fee + j.travel_fee)) > 0.01;
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where case when not exists (select 1 from public.scope_adjustments a where a.job_id = j.id and a.status = 'approved')
             then abs((j.quote ->> 'crew_payout')::numeric + (j.quote ->> 'business_take')::numeric - (j.quote ->> 'total')::numeric) > 0.01
                  or j.crew_payout <> (j.quote ->> 'crew_payout')::numeric or j.estimated_price <> (j.quote ->> 'total')::numeric
             else abs(j.crew_payout - (round((j.clean_subtotal + j.rush_fee)
                        * round(((j.quote ->> 'crew_payout')::numeric - (j.quote ->> 'travel_fee_cleaner')::numeric)
                                / nullif((j.quote ->> 'clean_subtotal')::numeric + (j.quote ->> 'rush_fee')::numeric, 0), 3), 2)
                        + j.travel_fee_cleaner)) > 0.01   -- the rate in the clean's own quote, not either rate card
        end;
  return query select 'price = clean + rush + travel; crew payout + business take = price (within a cent)'::text, n = 0 and m = 0,
    format('%s cleans where the parts do not sum, %s where payout and take do not', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.deposit_amount <> (j.quote ->> 'deposit')::numeric
     or abs(j.deposit_amount - round((j.quote ->> 'total')::numeric * (j.quote ->> 'deposit_pct')::numeric, 2)) > 0.01;
  return query select 'deposit = quoted share of the quoted total'::text, n = 0, format('%s cleans differ', n);
  select count(*) into n from public.scope_adjustments a join public.jobs j on j.id = a.job_id join sim.jobs sj on sj.job_id = j.id
  where (a.status = 'approved' and j.estimated_price <> a.proposed_price)
     or (a.status = 'rejected' and j.estimated_price <> (j.quote ->> 'total')::numeric)
     or (a.status = 'pending' and j.status <> 'scope_adjustment_pending');
  select count(*) into m from public.scope_adjustments a join sim.jobs sj on sj.job_id = a.job_id;
  return query select 'scope changes: approved ones set the price, declined ones left it'::text, n = 0, format('%s of %s scope requests inconsistent', n, m);
  -- 0.8.1: the cleaner's payout does not follow the owner's later pay-rate changes. Every clean
  -- pays what its quote promised, plus the booked share (the rate inside that quote) of each
  -- approved scope change. m counts the approved changes whose booked rate was no longer the
  -- rate card's when the customer answered: the cases the old code re-rated.
  select count(*) into n
  from public.jobs j join sim.jobs sj on sj.job_id = j.id
  cross join lateral (select round(((j.quote ->> 'crew_payout')::numeric - (j.quote ->> 'travel_fee_cleaner')::numeric)
                                   / nullif((j.quote ->> 'clean_subtotal')::numeric + (j.quote ->> 'rush_fee')::numeric, 0), 3) as pct) q
  where j.crew_payout is distinct from (j.quote ->> 'crew_payout')::numeric
        + coalesce((select sum(round((x.proposed_price - x.prev_price) * q.pct, 2))
                    from (select a.status, a.proposed_price,
                                 coalesce(lag(a.proposed_price) over (order by a.responded_at, a.created_at, a.id),
                                          (j.quote ->> 'total')::numeric) as prev_price
                          from public.scope_adjustments a where a.job_id = j.id and a.status = 'approved') x), 0);
  select count(*) into m
  from public.scope_adjustments a join public.jobs j on j.id = a.job_id join sim.jobs sj on sj.job_id = j.id
  where a.status = 'approved'
    and round(((j.quote ->> 'crew_payout')::numeric - (j.quote ->> 'travel_fee_cleaner')::numeric)
              / nullif((j.quote ->> 'clean_subtotal')::numeric + (j.quote ->> 'rush_fee')::numeric, 0), 3)
        is distinct from (case when c.sim_rate_card is not null and a.responded_at >= (c.sim_rate_card ->> 'updated_at')::timestamptz
                               then c.sim_rate_card else c.orig_rate_card end ->> 'cleaner_pay_pct')::numeric;
  return query select 'payout fixed at booking: quoted payout + booked share of each approved scope change, whatever the pay rate is now'::text, n = 0,
    format('%s cleans differ; %s approved changes were answered at another pay rate than the one booked', n, m);

  -- Owner overview against plain sums (as the owner, over the whole database: demo rows included)
  v_prev := current_setting('request.jwt.claims', true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', c.owner, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', c.owner::text, true);
  o := public.owner_overview();
  perform set_config('request.jwt.claims', coalesce(v_prev, ''), true);
  perform set_config('request.jwt.claim.sub', '', true);
  e := jsonb_build_object(
    'by_status', (select coalesce(jsonb_object_agg(q.status, q.n), '{}') from (select j.status, count(*) n from public.jobs j group by 1) q),
    'revenue_completed', (select coalesce(sum(estimated_price), 0) from public.jobs where status = 'completed'),
    'cleaner_payouts', (select coalesce(sum(crew_payout), 0) from public.jobs where status = 'completed'),
    'travel_fees', (select coalesce(sum(travel_fee), 0) from public.jobs where status <> 'cancelled'),
    'deposits_held', (select coalesce(sum(deposit_amount), 0) from public.jobs where status not in ('completed', 'cancelled')),
    'pipeline_value', (select coalesce(sum(estimated_price), 0) from public.jobs where status not in ('completed', 'cancelled')),
    'subscribers', (select count(*) from public.profiles where subscription_status = 'active'),
    'outside_free_radius', (select count(*) from public.jobs where travel_fee > 0),
    'collected', (select coalesce(sum(p.amount), 0) from public.payments p
                  where (p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund')) or (p.status = 'refunded' and p.kind = 'refund')),
    'unpaid_balances', 0);
  select count(*), string_agg(k.key || ': overview ' || coalesce(o ->> k.key, 'null') || ' vs ' || (e ->> k.key), '; ')
    into n, v
  from jsonb_each(e) k
  where case when jsonb_typeof(k.value) = 'object' then (o -> k.key) is distinct from k.value
             else (o ->> k.key)::numeric is distinct from (k.value #>> '{}')::numeric end;
  return query select 'owner_overview() totals equal the sums over jobs and payments'::text, n = 0,
    coalesce(v, format('revenue %s, payouts %s, collected %s, deposits held %s, pipeline %s, subscribers %s',
                       o ->> 'revenue_completed', o ->> 'cleaner_payouts', o ->> 'collected', o ->> 'deposits_held', o ->> 'pipeline_value', o ->> 'subscribers'));
  select coalesce(sum(p.amount) filter (where p.kind in ('deposit', 'balance')), 0)
       + coalesce(sum(p.amount) filter (where p.kind = 'refund'), 0) into n
  from public.payments p join sim.jobs sj on sj.job_id = p.job_id;
  select coalesce(sum(j.estimated_price) filter (where j.status = 'completed'), 0)
       + coalesce(sum(j.deposit_amount) filter (where j.status not in ('completed', 'cancelled')), 0)
       + coalesce((select sum(p.amount) from public.payments p join sim.jobs s2 on s2.job_id = p.job_id where p.kind = 'forfeit'), 0) into m
  from public.jobs j join sim.jobs sj on sj.job_id = j.id;
  return query select 'money taken = completed revenue + deposits held + forfeited deposits'::text, n = m, format('taken %s, accounted for %s', n, m);

  -- Plans and credits
  select count(*) into n from public.profiles where clean_credits < 0;
  select count(*) into m from public.profiles pr join sim.people p on p.uid = pr.id
  where pr.subscription_status = 'active'
    and pr.clean_credits <> (select deep_credits_per_year from public.subscription_plans where id = pr.subscription_plan)
                            - (select count(*) from public.jobs j where j.customer_id = pr.id and j.booking_type = 'credit_deep' and j.status <> 'cancelled');
  return query select 'plan credits: never negative, granted minus redeemed'::text, n = 0 and m = 0,
    format('%s negative balances, %s members whose credits do not add up, %s members', n, m,
           (select count(*) from public.profiles pr join sim.people p on p.uid = pr.id where pr.subscription_status = 'active'));
  select count(*) into n from public.profiles pr join sim.people p on p.uid = pr.id
  where (pr.subscription_status = 'active') is distinct from
        exists (select 1 from public.jobs j where j.id = pr.baseline_job_id and j.status = 'completed' and j.plan_id is not null);
  return query select 'a plan is active exactly when a baseline clean with a plan was approved'::text, n = 0, format('%s profiles differ', n);
  select count(*) into n
  from public.profiles pr join sim.people p on p.uid = pr.id
  join public.subscription_plans pl on pl.id = pr.subscription_plan
  cross join lateral (select coalesce(max(sim.ldate(j.scheduled_window)) filter (where j.booking_type = 'subscription_maintenance' and (j.status <> 'cancelled' or j.auto_generated)),
                                      (select sim.ldate(b.scheduled_window) from public.jobs b where b.id = pr.baseline_job_id)) as last
                      from public.jobs j where j.customer_id = pr.id) l
  where pr.subscription_status = 'active' and not pr.recurring_paused and pr.visit_weekday is not null and pr.visit_window is not null
    and exists (select 1 from public.jobs b where b.id = pr.baseline_job_id and b.status = 'completed')
    and not exists (select 1 from public.jobs j where j.customer_id = pr.id and j.booking_type = 'subscription_maintenance'
                      and j.scheduled_window > now() and j.status not in ('cancelled', 'completed'))
    and l.last < sim.today() - 1
    -- a visit that went away in the last two days is replaced at the next daily run
    and not exists (select 1 from public.jobs j where j.customer_id = pr.id and j.booking_type = 'subscription_maintenance'
                      and (j.cancelled_at > now() - interval '2 days' or j.scheduled_window > now() - interval '2 days'))
    and public.next_visit_date(l.last, pl.cadence_days, pr.visit_weekday, sim.today() - 1) <= sim.today() - 1 + 14;
  select count(*) into m from public.profiles pr join sim.people p on p.uid = pr.id where pr.subscription_status = 'active' and pr.visit_weekday is not null;
  return query select 'every active member with a chosen day has the next visit booked (or it is not due yet)'::text, n = 0, format('%s of %s members are missing a visit', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id join sim.people p on p.uid = j.customer_id
  join public.profiles pr on pr.id = p.uid
  where j.auto_generated and p.role_note is distinct from 'pref_changed'
    and not exists (select 1 from public.notifications nt where nt.job_id = j.id and nt.kind = 'job_rescheduled')
    and sj.rescued = 0
    and (extract(dow from j.scheduled_window at time zone 'America/Detroit')::integer <> p.wd
         or extract(hour from j.scheduled_window at time zone 'America/Detroit')::integer
            <> case p.win when 'morning' then 8 when 'midday' then 11 when 'afternoon' then 14 else 17 end);
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id where j.auto_generated;
  return query select 'recurring visits fall on the member''s chosen weekday and window'::text, n = 0, format('%s of %s generated visits are off', n, m);
  select count(*) into n from public.profiles pr join sim.people p on p.uid = pr.id
  where pr.visit_weekday is not null and (pr.visit_weekday <> p.wd or pr.visit_window <> p.win);
  return query select 'stored visit preferences are the ones the members chose'::text, n = 0, format('%s differ', n);

  -- Crew
  select count(*) into n from public.jobs j join public.profiles pr on pr.id = j.crew_id
  where not pr.crew_active and j.status in ('accepted') and j.scheduled_window > now();
  return query select 'no upcoming clean is assigned to a deactivated cleaner'::text, n = 0, format('%s such cleans', n);
  select count(*) into n from public.jobs a join public.jobs b on b.crew_id = a.crew_id and b.id > a.id
  join sim.people p on p.uid = a.crew_id
  where a.status <> 'cancelled' and b.status <> 'cancelled'
    and ((a.scheduled_window < b.scheduled_end and b.scheduled_window < a.scheduled_end)
      or abs(extract(epoch from (a.started_at - b.started_at))) < 45 * 60);
  return query select 'no cleaner has two cleans in overlapping arrival windows or started within 45 minutes'::text, n = 0, format('%s overlapping pairs', n);
  -- The app's own rule (0.8.1, CS012), over every clean and not only the simulated ones: nobody
  -- holds two cleans whose arrival windows overlap. Pairs that existed before the rule would show here.
  select count(*) into n from public.jobs a join public.jobs b on b.crew_id = a.crew_id and b.id > a.id
  where a.status in ('accepted', 'in_progress', 'scope_adjustment_pending') and b.status in ('accepted', 'in_progress', 'scope_adjustment_pending')
    and a.scheduled_window < coalesce(b.scheduled_end, b.scheduled_window + interval '2 hours')
    and b.scheduled_window < coalesce(a.scheduled_end, a.scheduled_window + interval '2 hours');
  select coalesce(sum(l.n), 0) into m from sim.log l where l.kind = 'refusal' and l.sqlstate = 'CS012';
  return query select 'no cleaner holds two cleans whose arrival windows overlap (the app refuses it: CS012)'::text, n = 0,
    format('%s overlapping pairs held; %s attempts refused during the run', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where (j.status = 'open') is distinct from (j.crew_id is null and j.accepted_at is null)
    and j.status not in ('cancelled');
  return query select 'open cleans have no cleaner, every other active clean has one'::text, n = 0, format('%s cleans differ', n);

  -- Time
  select count(*) into n from (
    select unnest(array[j.created_at, j.accepted_at, j.started_at, j.submitted_at, j.approved_at, j.completed_at, j.cancelled_at, j.updated_at]) t
      from public.jobs j join sim.jobs sj on sj.job_id = j.id
    union all select r.created_at from public.job_rooms r join sim.jobs sj on sj.job_id = r.job_id
    union all select ph.created_at from public.job_photos ph join sim.jobs sj on sj.job_id = ph.job_id
    union all select ms.created_at from public.messages ms join sim.jobs sj on sj.job_id = ms.job_id
    union all select unnest(array[p.created_at, p.updated_at]) from public.payments p join sim.jobs sj on sj.job_id = p.job_id
    union all select unnest(array[a.created_at, a.responded_at]) from public.scope_adjustments a join sim.jobs sj on sj.job_id = a.job_id
    union all select unnest(array[nt.created_at, nt.read_at, nt.delivered_at]) from public.notifications nt
              where nt.job_id in (select job_id from sim.jobs) or nt.user_id in (select uid from sim.people)
    union all select ja.updated_at from public.job_access ja join sim.jobs sj on sj.job_id = ja.job_id
    union all select jn.updated_at from public.job_owner_notes jn join sim.jobs sj on sj.job_id = jn.job_id
    union all select pr.created_at from public.profiles pr join sim.people p on p.uid = pr.id
    union all select unnest(array[u.created_at, u.email_confirmed_at]) from auth.users u join sim.people p on p.uid = u.id
    union all select unnest(array[i.created_at, i.accepted_at, i.revoked_at, i.emailed_at]) from public.crew_invites i
              where i.id in (select r.id::uuid from sim.registry r where r.tbl = 'crew_invites')
    union all select cv.checked_at from public.crew_vetting cv join sim.people p on p.uid = cv.crew_id
    union all select h.created_at from public.hubs h where h.id = c.hub2
  ) q where q.t > now() + interval '1 minute';
  return query select 'no timestamp lies in the future (arrival windows, auto-approval and invite expiry aside)'::text, n = 0, format('%s future timestamps', n);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.accepted_at < j.created_at or j.started_at < j.accepted_at or j.submitted_at < j.started_at
     or j.completed_at < j.submitted_at or j.approved_at is distinct from j.completed_at
     or j.cancelled_at < j.created_at or j.updated_at < j.created_at
     or (j.status = 'completed') is distinct from (j.completed_at is not null)
     or (j.status = 'cancelled') is distinct from (j.cancelled_at is not null)
     or (j.status in ('in_progress', 'pending_review', 'touch_up', 'completed', 'scope_adjustment_pending') and j.started_at is null and j.cancelled_at is null)
     or (j.started_at < j.scheduled_window - interval '12 hours' and j.started_at < c.finished_at - interval '7 hours')  -- (finish() may start tomorrow's first cleans, see README)
     or j.created_at > j.scheduled_window;
  return query select 'job timelines run in order: booked, accepted, started, submitted, approved'::text, n = 0, format('%s cleans out of order', n);
  select count(*) into n from (
    select 1 from public.payments p join public.jobs j on j.id = p.job_id join sim.jobs sj on sj.job_id = j.id
      where p.created_at < j.created_at - interval '1 minute' or (p.kind = 'balance' and p.created_at is distinct from j.completed_at)
    union all select 1 from public.job_photos ph join public.jobs j on j.id = ph.job_id join sim.jobs sj on sj.job_id = j.id
      where (ph.stage = 'customer' and ph.created_at is distinct from j.created_at and not j.auto_generated)
         or (ph.stage <> 'customer' and (ph.created_at < j.started_at or ph.created_at > coalesce(j.completed_at, now()) + interval '1 minute'))
    union all select 1 from public.messages ms join public.jobs j on j.id = ms.job_id join sim.jobs sj on sj.job_id = j.id
      where ms.created_at < j.created_at
    union all select 1 from public.notifications nt join public.jobs j on j.id = nt.job_id join sim.jobs sj on sj.job_id = j.id
      where nt.created_at < j.created_at or nt.read_at < nt.created_at
    union all select 1 from public.job_rooms r join public.jobs j on j.id = r.job_id join sim.jobs sj on sj.job_id = j.id
      where r.created_at is distinct from j.created_at
  ) q;
  return query select 'rooms, photos, payments, messages and notifications are dated inside their clean''s life'::text, n = 0, format('%s rows out of place', n);
  select count(*) into n from public.notifications nt
  where (nt.job_id in (select job_id from sim.jobs) or nt.user_id in (select uid from sim.people))
    and nt.delivered_at is null and nt.created_at <= coalesce(c.finished_at, now());
  return query select 'no simulated notification is waiting to be pushed or emailed'::text, n = 0, format('%s undelivered', n);
  select count(*) into n from public.notifications nt join public.jobs j on j.id = nt.job_id join sim.jobs sj on sj.job_id = j.id
  where nt.kind in ('visit_scheduled', 'job_booked', 'visit_reminder')
    and not exists (select 1 from public.notifications r where r.job_id = j.id and r.kind = 'job_rescheduled')
    and sj.rescued = 0
    and position(public.notify_when(j.scheduled_window) in nt.body) = 0;
  select count(*) into m from public.notifications nt join sim.jobs sj on sj.job_id = nt.job_id where nt.kind in ('visit_scheduled', 'job_booked', 'visit_reminder');
  return query select 'dates printed in notifications are the clean''s true date'::text, n = 0, format('%s of %s notifications name another date', n, m);

  -- Rules that depend on the clock
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where sj.outcome in ('cancel_free', 'cancel_late') and j.status = 'cancelled'
    and exists (select 1 from public.payments p where p.job_id = j.id and p.kind = 'refund')
        is distinct from (j.scheduled_window - j.cancelled_at >= make_interval(secs => 3600 * coalesce((j.quote ->> 'cancel_free_hours')::numeric, 48)));
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id where sj.outcome in ('cancel_free', 'cancel_late') and j.status = 'cancelled';
  return query select 'customer cancellations: refunded exactly when cancelled at least the free-cancellation hours ahead'::text, n = 0, format('%s of %s cancellations disagree with their timestamps', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where not j.auto_generated and sj.rescued = 0
    and not exists (select 1 from public.notifications r where r.job_id = j.id and r.kind = 'job_rescheduled')
    and j.rush is distinct from (j.scheduled_window - j.created_at < make_interval(hours => coalesce((j.quote ->> 'rush_hours')::integer, 24)));
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id where j.rush;
  return query select 'rush fee exactly on cleans booked inside the rush window'::text, n = 0, format('%s cleans disagree with their timestamps (%s rush cleans)', n, m);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.status = 'pending_review' and (j.auto_approve_at is null or j.auto_approve_at <= now());
  select count(*) into m from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where j.status <> 'pending_review' and j.auto_approve_at is not null;
  return query select 'walk-throughs waiting: auto-approval lies ahead; nothing else carries one'::text, n = 0 and m = 0, format('%s overdue, %s stray', n, m);

  -- Geography
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where (j.travel_fee > 0) is distinct from ((j.quote ->> 'distance_miles')::numeric > (j.quote ->> 'free_radius_miles')::numeric)
     or j.distance_miles > (j.quote ->> 'max_service_miles')::numeric;
  select count(*) into m from public.jobs j join sim.people p on p.uid = j.customer_id where p.area = 'outside';
  return query select 'travel fee exactly beyond the free radius; nothing booked outside the service area'::text, n = 0 and m = 0,
    format('%s cleans with a wrong travel fee, %s booked outside the area, %s cleans carry a travel fee', n, m,
           (select count(*) from public.jobs j join sim.jobs sj on sj.job_id = j.id where j.travel_fee > 0));

  -- The demo itself
  select count(*) into n from public.profiles pr where pr.id = any (demo_ids)
    and pr.role = case pr.id when demo_ids[2] then 'crew' when demo_ids[6] then 'owner' else 'customer' end and pr.crew_active;
  select count(*) into m from public.jobs j where j.customer_id = any (demo_ids) and exists (select 1 from sim.jobs sj where sj.job_id = j.id);
  return query select 'the seven demo seats are intact and none of their cleans belongs to the simulation'::text, n = 7 and m = 0,
    format('%s of 7 demo profiles as seeded, %s demo cleans claimed by the simulation', n, m);

  -- The present
  select jsonb_build_object(
    'in_progress', count(*) filter (where j.status = 'in_progress'),
    'awaiting_walk_through', count(*) filter (where j.status = 'pending_review'),
    'touch_up', count(*) filter (where j.status = 'touch_up'),
    'upcoming_assigned', count(*) filter (where j.status = 'accepted' and j.scheduled_window > now()),
    'upcoming_open', count(*) filter (where j.status = 'open' and j.scheduled_window > now())) into o
  from public.jobs j join sim.jobs sj on sj.job_id = j.id;
  select count(*) into n from public.crew_invites i
  where i.id in (select r.id::uuid from sim.registry r where r.tbl = 'crew_invites') and i.accepted_at is null and i.revoked_at is null and i.expires_at > now();
  return query select 'today looks like a running business'::text,
    (o ->> 'in_progress')::integer >= 1 and (o ->> 'awaiting_walk_through')::integer >= 1 and (o ->> 'upcoming_assigned')::integer >= 1 and n >= 1,
    o::text || format(', pending invites %s', n);
  select count(*) into n from public.jobs j join sim.jobs sj on sj.job_id = j.id
  where (j.status in ('open', 'accepted') and j.scheduled_end < now() - interval '1 day')
     or (j.status in ('in_progress', 'touch_up', 'scope_adjustment_pending') and j.started_at < now() - interval '2 days');
  return query select 'nothing is stuck: no stale open, started or touch-up cleans'::text, n = 0, format('%s stale cleans', n);

  -- The shape of the six months (informational targets)
  select jsonb_build_object(
    'jobs', count(*),
    'completed', count(*) filter (where j.status = 'completed'),
    'cancelled_pct', round(100.0 * count(*) filter (where j.status = 'cancelled' and j.cancel_reason is distinct from 'Customer no-show') / greatest(count(*), 1), 1),
    'no_show_pct', round(100.0 * (count(*) filter (where j.cancel_reason = 'Customer no-show')
                    + (select count(*) from public.job_owner_notes jn join sim.jobs s3 on s3.job_id = jn.job_id where jn.note like '%Crew no-show%')) / greatest(count(*), 1), 1),
    'touch_up_pct', round(100.0 * (select count(distinct nt.job_id) from public.notifications nt join sim.jobs s3 on s3.job_id = nt.job_id where nt.kind = 'touch_up_requested') / greatest(count(*), 1), 1),
    'scope_change_pct', round(100.0 * (select count(distinct a.job_id) from public.scope_adjustments a join sim.jobs s3 on s3.job_id = a.job_id) / greatest(count(*), 1), 1),
    'rescheduled_pct', round(100.0 * (select count(distinct nt.job_id) from public.notifications nt join sim.jobs s3 on s3.job_id = nt.job_id where nt.kind = 'job_rescheduled') / greatest(count(*), 1), 1),
    'recurring_visits', count(*) filter (where j.auto_generated),
    'rush', count(*) filter (where j.rush),
    'weekend_share_pct', round(100.0 * count(*) filter (where extract(dow from j.scheduled_window at time zone 'America/Detroit') in (0, 6)) / greatest(count(*), 1), 1),
    'first_60_days', count(*) filter (where j.created_at < sim.ts(c.start_date + 60, '0')),
    'last_60_days', count(*) filter (where j.created_at >= sim.ts(c.start_date + c.day - 60, '0'))) into o
  from public.jobs j join sim.jobs sj on sj.job_id = j.id;
  return query select 'scale and mix'::text, (o ->> 'jobs')::integer between 450 and 750, o::text;
  select jsonb_build_object(
    'customers', count(*) filter (where p.kind = 'customer' and p.created),
    'members', (select count(*) from public.profiles pr join sim.people p2 on p2.uid = pr.id where pr.subscription_status = 'active'),
    'refused_outside_area', count(*) filter (where p.area = 'outside' and p.created),
    'cleaners', count(*) filter (where p.kind = 'crew' and p.joined),
    'cleaners_deactivated', (select count(*) from public.profiles pr join sim.people p2 on p2.uid = pr.id where pr.role = 'crew' and not pr.crew_active),
    'cleaners_cleared', (select count(*) from public.crew_vetting cv join sim.people p2 on p2.uid = cv.crew_id where cv.id_checked and cv.background_checked)) into o
  from sim.people p;
  return query select 'people'::text, (o ->> 'customers')::integer >= 55 and (o ->> 'cleaners')::integer = 8, o::text;
  return query select 'row counts'::text, true, (select jsonb_object_agg(k.key, jsonb_build_object('now', k.value, 'before', c.baseline -> k.key))::text
                                                 from jsonb_each(sim._counts()) k where k.value <> coalesce(c.baseline -> k.key, '0'::jsonb));
end $$;

-- ---------------------------------------------------------------------------------------------
-- teardown: removes what the simulator created, and only that
-- ---------------------------------------------------------------------------------------------
create function sim.teardown() returns jsonb language plpgsql as $$
declare c sim.cfg; res jsonb := '{}'::jsonb; n bigint; v_now jsonb; v_rate text := 'untouched';
begin
  perform sim.guard();
  select * into c from sim.cfg where id = 1 for update;
  if not found then return jsonb_build_object('removed', 'nothing: no simulation is set up'); end if;

  delete from public.jobs where id in (select job_id from sim.jobs);
  get diagnostics n = row_count; res := res || jsonb_build_object('jobs', n);
  delete from public.jobs where customer_id in (select uid from sim.people);
  get diagnostics n = row_count; res := res || jsonb_build_object('jobs_booked_after_the_run', n);
  delete from public.crew_invites where id in (select r.id::uuid from sim.registry r where r.tbl = 'crew_invites')
     or email in (select email from sim.people);
  get diagnostics n = row_count; res := res || jsonb_build_object('crew_invites', n);
  delete from public.hubs where id in (select r.id::uuid from sim.registry r where r.tbl = 'hubs');
  get diagnostics n = row_count; res := res || jsonb_build_object('hubs', n);
  delete from auth.users where id in (select uid from sim.people) and email like 'sim+%@clearsweep.demo';
  get diagnostics n = row_count; res := res || jsonb_build_object('accounts', n);

  -- Settings the simulated owner changed go back, unless somebody changed them again since.
  if c.sim_rate_card is not null then
    if (select to_jsonb(rc) from public.rate_card rc where rc.id = 1) = c.sim_rate_card then
      update public.rate_card rc set (deep_base, base_sqft, base_bedrooms, base_bathrooms, per_100_sqft, extra_bedroom, extra_bathroom,
          flooring_pct, condition_mult, move_out_mult, maintenance_ratio, sqft_per_labor_hour, travel_free_miles, travel_per_mile,
          travel_cleaner_share, deposit_pct, cancel_free_hours, rush_hours, rush_pct, cleaner_pay_pct, auto_approve_hours,
          updated_at, updated_by, max_service_miles, max_days_ahead)
        = (select o.deep_base, o.base_sqft, o.base_bedrooms, o.base_bathrooms, o.per_100_sqft, o.extra_bedroom, o.extra_bathroom,
          o.flooring_pct, o.condition_mult, o.move_out_mult, o.maintenance_ratio, o.sqft_per_labor_hour, o.travel_free_miles, o.travel_per_mile,
          o.travel_cleaner_share, o.deposit_pct, o.cancel_free_hours, o.rush_hours, o.rush_pct, o.cleaner_pay_pct, o.auto_approve_hours,
          o.updated_at, o.updated_by, o.max_service_miles, o.max_days_ahead
           from jsonb_populate_record(null::public.rate_card, c.orig_rate_card) o)
      where rc.id = 1;
      v_rate := 'restored';
    else
      v_rate := 'left as it is: it was changed again after the simulation';
    end if;
  end if;
  res := res || jsonb_build_object('rate_card', v_rate);
  update public.app_settings set require_crew_vetting = c.orig_require_vetting
  where id = 1 and require_crew_vetting is distinct from c.orig_require_vetting;

  delete from sim.events where true;
  delete from sim.jobs where true;
  delete from sim.people where true;
  delete from sim.registry where true;
  delete from sim.log where true;
  delete from sim.timing where true;
  delete from sim.cfg where true;
  v_now := sim._counts();
  return jsonb_build_object('removed', res,
    'row_counts_back_to_before_setup', v_now = c.baseline,
    'differences', (select coalesce(jsonb_object_agg(k.key, jsonb_build_object('before', c.baseline -> k.key, 'now', k.value)), '{}'::jsonb)
                    from jsonb_each(v_now) k where k.value is distinct from (c.baseline -> k.key)));
end $$;

create function sim.status() returns jsonb language sql stable as $$
  select jsonb_build_object(
    'set_up', exists (select 1 from sim.cfg),
    'cfg', (select jsonb_build_object('seed', seed, 'first_day', start_date, 'next_day', start_date + day, 'day', day,
                                      'days_left_before_today', sim.today() - start_date - day, 'finished', finished,
                                      'acts_as_api_roles', use_roles, 'trigger_mode', trig_mode) from sim.cfg),
    'jobs_by_status', (select jsonb_object_agg(q.status, q.n) from (select j.status, count(*) n from public.jobs j join sim.jobs s on s.job_id = j.id group by 1) q),
    'people', (select jsonb_object_agg(q.kind, q.n) from (select kind, count(*) n from sim.people where created group by 1) q),
    'log', (select jsonb_object_agg(q.kind, q.n) from (select kind, sum(n) n from sim.log group by 1) q),
    'calls', (select jsonb_agg(jsonb_build_object('call', call, 'days', days, 'ms', ms) order by id) from sim.timing));
$$;

-- Nothing in schema sim is callable through the API.
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all functions in schema sim from %I', r);
      execute format('revoke all on all tables in schema sim from %I', r);
      execute format('revoke all on all sequences in schema sim from %I', r);
    end if;
  end loop;
  revoke all on all functions in schema sim from public;
end $$;

