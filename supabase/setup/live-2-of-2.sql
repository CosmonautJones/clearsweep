-- ClearSweep live database, part 2 of 2 (migrations 15-19, then lock the demo accounts). Run after part 1.
-- ===== 20261129000015_pilot_foundation.sql =====
-- ClearSweep v0.4.0 — pilot foundation: invite-only crew, private profiles, entry notes,
-- private photos, service area, go_live(), and no anonymous access to functions.
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-design.md ("Phase 1 — contracts").
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column phone text,
  add column crew_active boolean not null default true,
  add constraint profiles_phone_len check (phone is null or char_length(phone) <= 40),
  add constraint profiles_full_name_len check (char_length(full_name) <= 120);

alter table public.rate_card
  add column max_service_miles numeric not null default 30
    constraint rate_card_max_service_miles_range check (max_service_miles between 1 and 500);

-- Self-service profile edits. role, crew_active, online, credits, plan and home_* change only
-- through security-definer functions (set_online, book_clean, accept_crew_invite, ...).
revoke update on public.profiles from authenticated, anon;
grant update (full_name, phone, address, lat, lng, crew_radius_miles) on public.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Tables (RLS on, no direct writes)
-- ---------------------------------------------------------------------------
create table public.app_settings (
  id integer primary key check (id = 1),
  live boolean not null default false
);
insert into public.app_settings (id, live) values (1, false);

create table public.crew_invites (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(email)),
  full_name text,
  token uuid not null unique default gen_random_uuid(),
  invited_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  accepted_by uuid references public.profiles (id) on delete set null,
  accepted_at timestamptz,
  revoked_at timestamptz
);
-- At most one open invite per email; invite_crew() retires the previous one first.
create unique index crew_invites_open_email_idx on public.crew_invites (email)
  where accepted_at is null and revoked_at is null;
create index crew_invites_invited_by_idx on public.crew_invites (invited_by);
create index crew_invites_accepted_by_idx on public.crew_invites (accepted_by);

-- Entry instructions (door code, lockbox, pets). Deliberately not a jobs column: open jobs are
-- visible to every active cleaner, these notes are not.
create table public.job_access (
  job_id uuid primary key references public.jobs (id) on delete cascade,
  notes text not null check (char_length(notes) between 1 and 1000),
  updated_at timestamptz not null default now()
);

alter table public.app_settings enable row level security;
alter table public.crew_invites enable row level security;
alter table public.job_access enable row level security;

revoke all on public.app_settings, public.crew_invites, public.job_access from anon, authenticated, public;
grant select on public.app_settings, public.crew_invites, public.job_access to authenticated;

create policy app_settings_read on public.app_settings for select to authenticated using (true);
create policy crew_invites_owner_read on public.crew_invites for select to authenticated
  using ((select public.is_owner()));
-- is_job_participant = the job's customer or its assigned cleaner. Never open-job crew.
create policy job_access_read on public.job_access for select to authenticated
  using (public.is_job_participant(job_id) or (select public.is_owner()));

-- ---------------------------------------------------------------------------
-- 3. Roles: sign-up is always a customer; crew means *active* crew
-- ---------------------------------------------------------------------------
-- Sign-up metadata is written by the browser, so it must never choose the role.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, role, full_name, phone)
  values (
    new.id,
    'customer',
    left(coalesce(nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''), split_part(new.email, '@', 1), ''), 120),
    nullif(left(trim(new.raw_user_meta_data ->> 'phone'), 40), '')
  )
  on conflict (id) do nothing;
  return new;
end $$;

-- Used by jobs_read, can_view_job and accept_job: a deactivated cleaner stops seeing and
-- claiming open jobs, but keeps the jobs already assigned to them (those check crew_id).
create or replace function public.is_crew() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'crew' and crew_active);
$$;

create or replace function public.set_online(p_online boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_online and exists (select 1 from profiles where id = auth.uid() and role = 'crew' and not crew_active) then
    raise exception 'Your crew account is not active';
  end if;
  update profiles set online = coalesce(p_online, false) where id = auth.uid();
end $$;

-- A profile row is visible to its owner and to the business owner. Everyone else gets names
-- through job_people() / people_names().
drop policy profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using (id = (select auth.uid()) or (select public.is_owner()));

-- ---------------------------------------------------------------------------
-- 4. Names without profile rows
-- ---------------------------------------------------------------------------
-- The job's customer and assigned cleaner. No rows when the caller may not view the job.
create function public.job_people(p_job_id uuid) returns table (id uuid, full_name text, role text)
language sql stable security definer set search_path = public as $$
  select p.id, p.full_name, case when p.id = j.customer_id then 'customer' else 'crew' end
  from jobs j
  join profiles p on p.id in (j.customer_id, j.crew_id)
  where j.id = p_job_id and public.can_view_job(j.id);
$$;

-- Names for the ids the caller is entitled to: themselves, people they share a job with,
-- customers of open jobs (active crew), anyone (owner). Other ids are silently dropped.
create function public.people_names(p_ids uuid[]) returns table (id uuid, full_name text)
language sql stable security definer set search_path = public as $$
  select p.id, p.full_name
  from profiles p
  where p.id = any (p_ids)
    and auth.uid() is not null
    and (p.id = auth.uid()
         or public.is_owner()
         or exists (select 1 from jobs j
                    where (j.customer_id = auth.uid() and j.crew_id = p.id)
                       or (j.crew_id = auth.uid() and j.customer_id = p.id))
         or (public.is_crew()
             and exists (select 1 from jobs j where j.customer_id = p.id and j.status = 'open')));
$$;

-- ---------------------------------------------------------------------------
-- 5. Entry notes
-- ---------------------------------------------------------------------------
create function public.set_job_access(p_job_id uuid, p_notes text) returns void
language plpgsql security definer set search_path = public as $$
declare v_notes text := nullif(btrim(coalesce(p_notes, ''), E' \t\r\n'), '');
begin
  if not exists (select 1 from jobs where id = p_job_id and customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_notes is null then
    delete from job_access where job_id = p_job_id;
    return;
  end if;
  if char_length(v_notes) > 1000 then
    raise exception 'Entry instructions are limited to 1000 characters';
  end if;
  insert into job_access (job_id, notes) values (p_job_id, v_notes)
  on conflict (job_id) do update set notes = excluded.notes, updated_at = now();
end $$;

-- ---------------------------------------------------------------------------
-- 6. Private photos
-- ---------------------------------------------------------------------------
-- New uploads are referenced as 'sb://job-photos/<object path>'. A reference may only point
-- into the caller's own folder: can_view_photo() grants read access to whatever a viewable job
-- references, so accepting a foreign path would let a caller attach (and then read) somebody
-- else's photo. Non-sb:// values ('/demo/...', 'https://...') are not storage objects.
create function public.own_photo_ref(p_url text) returns boolean
language sql stable set search_path = public as $$
  select p_url is null
      or left(p_url, 5) <> 'sb://'
      or (auth.uid() is not null
          and starts_with(p_url, 'sb://job-photos/' || auth.uid()::text || '/')
          and position('..' in p_url) = 0);
$$;

-- p_name is storage.objects.name. True when a job the caller may view references the object.
create function public.can_view_photo(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
           select 1 from job_rooms r
           where ('sb://job-photos/' || p_name) in (r.customer_photo_url, r.crew_before_photo_url, r.crew_after_photo_url)
             and (public.can_view_job(r.job_id) or public.is_owner()))
      or exists (
           select 1 from job_photos ph
           where ph.url = 'sb://job-photos/' || p_name
             and (public.can_view_job(ph.job_id) or public.is_owner()));
$$;
create index job_photos_url_idx on public.job_photos (url);

update storage.buckets set public = false where id = 'job-photos';

-- The insert policy (own folder) from 20261127000001 stays. There is deliberately no update or
-- delete policy: photos are evidence.
create policy job_photos_select on storage.objects for select to authenticated
  using (bucket_id = 'job-photos'
         and ((storage.foldername(name))[1] = (select auth.uid())::text
              or (select public.is_owner())
              or public.can_view_photo(name)));

create or replace function public.crew_update_room(
  p_room_id uuid, p_before_url text default null, p_after_url text default null, p_completed boolean default null
) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype;
begin
  select * into v_room from job_rooms where id = p_room_id;
  if v_room.id is null then raise exception 'Room not found'; end if;
  select * into v_job from jobs where id = v_room.job_id;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'scope_adjustment_pending', 'touch_up') then
    raise exception 'Start the job before uploading photos';
  end if;
  if not (public.own_photo_ref(p_before_url) and public.own_photo_ref(p_after_url)) then
    raise exception 'Invalid photo reference';
  end if;
  if p_completed is true and coalesce(p_after_url, v_room.crew_after_photo_url) is null then
    raise exception 'Upload an After photo first';
  end if;
  update job_rooms set
    crew_before_photo_url = coalesce(p_before_url, crew_before_photo_url),
    crew_after_photo_url = coalesce(p_after_url, crew_after_photo_url),
    is_completed = coalesce(p_completed, is_completed)
  where id = p_room_id;
end $$;

create or replace function public.add_job_photo(p_room_id uuid, p_stage text, p_checkpoint text, p_url text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype; v_id uuid;
begin
  select * into v_room from job_rooms where id = p_room_id;
  if v_room.id is null then raise exception 'Room not found'; end if;
  select * into v_job from jobs where id = v_room.job_id;
  if p_stage not in ('before', 'after') then raise exception 'Crews add before/after photos only'; end if;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'scope_adjustment_pending', 'touch_up') then raise exception 'Start the job first'; end if;
  if coalesce(p_url, '') = '' then raise exception 'Missing photo'; end if;
  if not public.own_photo_ref(p_url) then raise exception 'Invalid photo reference'; end if;
  insert into job_photos (job_id, room_id, stage, checkpoint, url, created_by)
  values (v_job.id, p_room_id, p_stage, p_checkpoint, p_url, auth.uid()) returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Service area
-- ---------------------------------------------------------------------------
-- The pricing engine and the booking routine from 20261127000008 keep their bodies under a
-- *_base name; the public names become thin layers that add the service-area rules.
-- (Both *_base functions keep their privileges: no API role can execute them.)
alter function public.compute_quote(text, text, integer, integer, numeric, text[], text, double precision, double precision, timestamptz, text) rename to compute_quote_base;

-- Adds `serviceable` and `max_service_miles`. Not serviceable when the nearest active hub is
-- farther than max_service_miles or there is no active hub. Without coordinates (a quote before
-- an address is chosen) the quote is serviceable; book_clean() insists on coordinates.
create function public.compute_quote(
  p_booking_type text, p_tier text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_lat double precision, p_lng double precision,
  p_scheduled_window timestamptz, p_plan text
) returns jsonb
language sql stable security definer set search_path = public as $$
  select q || jsonb_build_object(
           'serviceable', p_lat is null or p_lng is null
                          or coalesce((q ->> 'distance_miles')::numeric <= rc.max_service_miles, false),
           'max_service_miles', rc.max_service_miles)
  from public.compute_quote_base(p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
                                 p_lat, p_lng, p_scheduled_window, p_plan) as q
  cross join rate_card rc
  where rc.id = 1;
$$;

alter function public.book_clean(text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) rename to book_clean_base;

-- Same contract as before, plus: coordinates are required, photo references must be the
-- caller's own, and the address must be inside the service area (errcode CS005). All three are
-- checked before book_clean_base() spends a deep-clean credit or writes anything.
create function public.book_clean(
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare r jsonb; d jsonb; q jsonb;
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'customer') then
    raise exception 'Only customers can book';
  end if;
  -- Without coordinates neither the travel fee nor the service area can be checked.
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception 'Choose your address from the suggestions';
  end if;
  if jsonb_typeof(p_rooms) = 'array' then
    for r in select * from jsonb_array_elements(p_rooms) loop
      if not public.own_photo_ref(r ->> 'customer_photo_url') then raise exception 'Invalid photo reference'; end if;
      if jsonb_typeof(r -> 'detail_photos') = 'array' then
        for d in select * from jsonb_array_elements(r -> 'detail_photos') loop
          if not public.own_photo_ref(d ->> 'url') then raise exception 'Invalid photo reference'; end if;
        end loop;
      end if;
    end loop;
  end if;
  q := public.compute_quote(p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
                            p_lat, p_lng, p_scheduled_window, null);
  if (q ->> 'serviceable')::boolean is not true then
    raise exception using errcode = 'CS005', message = 'Outside our service area';
  end if;
  return public.book_clean_base(p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms,
    p_flooring, p_condition, p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

create or replace function public.update_rate_card(p jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if (p ->> 'max_service_miles')::numeric not between 1 and 500 then
    raise exception 'Service area limit must be between 1 and 500 miles';
  end if;
  update rate_card set
    deep_base = coalesce((p ->> 'deep_base')::numeric, deep_base),
    base_sqft = coalesce((p ->> 'base_sqft')::int, base_sqft),
    base_bedrooms = coalesce((p ->> 'base_bedrooms')::int, base_bedrooms),
    base_bathrooms = coalesce((p ->> 'base_bathrooms')::int, base_bathrooms),
    per_100_sqft = coalesce((p ->> 'per_100_sqft')::numeric, per_100_sqft),
    extra_bedroom = coalesce((p ->> 'extra_bedroom')::numeric, extra_bedroom),
    extra_bathroom = coalesce((p ->> 'extra_bathroom')::numeric, extra_bathroom),
    flooring_pct = coalesce(p -> 'flooring_pct', flooring_pct),
    condition_mult = coalesce(p -> 'condition_mult', condition_mult),
    move_out_mult = coalesce((p ->> 'move_out_mult')::numeric, move_out_mult),
    maintenance_ratio = coalesce((p ->> 'maintenance_ratio')::numeric, maintenance_ratio),
    sqft_per_labor_hour = coalesce((p ->> 'sqft_per_labor_hour')::int, sqft_per_labor_hour),
    travel_free_miles = coalesce((p ->> 'travel_free_miles')::numeric, travel_free_miles),
    travel_per_mile = coalesce((p ->> 'travel_per_mile')::numeric, travel_per_mile),
    travel_cleaner_share = coalesce((p ->> 'travel_cleaner_share')::numeric, travel_cleaner_share),
    deposit_pct = coalesce((p ->> 'deposit_pct')::numeric, deposit_pct),
    cancel_free_hours = coalesce((p ->> 'cancel_free_hours')::int, cancel_free_hours),
    rush_hours = coalesce((p ->> 'rush_hours')::int, rush_hours),
    rush_pct = coalesce((p ->> 'rush_pct')::numeric, rush_pct),
    cleaner_pay_pct = coalesce((p ->> 'cleaner_pay_pct')::numeric, cleaner_pay_pct),
    auto_approve_hours = coalesce((p ->> 'auto_approve_hours')::int, auto_approve_hours),
    max_service_miles = coalesce((p ->> 'max_service_miles')::numeric, max_service_miles),
    updated_at = now(), updated_by = auth.uid()
  where id = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 8. Crew invites
-- ---------------------------------------------------------------------------
create function public.invite_crew(p_email text, p_full_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_name text := nullif(left(trim(coalesce(p_full_name, '')), 120), '');
  inv crew_invites%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if char_length(v_email) > 254 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Enter a valid email address';
  end if;
  if exists (select 1 from auth.users u join profiles p on p.id = u.id
             where lower(u.email) = v_email and p.role <> 'customer') then
    raise exception 'That email already belongs to a crew or owner account';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('crew_invite:' || v_email, 0));
  -- Re-inviting replaces the earlier invite: its link stops working.
  update crew_invites set revoked_at = now()
  where email = v_email and accepted_at is null and revoked_at is null;
  insert into crew_invites (email, full_name, invited_by) values (v_email, v_name, auth.uid())
  returning * into inv;
  return jsonb_build_object('id', inv.id, 'token', inv.token, 'email', inv.email, 'expires_at', inv.expires_at);
end $$;

create function public.revoke_crew_invite(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare inv crew_invites%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into inv from crew_invites where id = p_id for update;
  if inv.id is null then raise exception 'Invite not found'; end if;
  if inv.accepted_at is not null then raise exception 'This invite was already accepted'; end if;
  update crew_invites set revoked_at = now() where id = p_id and revoked_at is null;
end $$;

-- The one function a signed-out visitor may call (the invite page, before sign-up). An unknown,
-- revoked, expired or used token all give the same answer: {email: null, full_name: null, valid: false}.
create function public.crew_invite_info(p_token uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('email', i.email, 'full_name', i.full_name, 'valid', i.id is not null)
  from (select 1) one
  left join crew_invites i
    on i.token = p_token and i.accepted_at is null and i.revoked_at is null and i.expires_at > now();
$$;

create function public.accept_crew_invite(p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  inv crew_invites%rowtype;
  me profiles%rowtype;
  v_email text; v_confirmed timestamptz;
begin
  if auth.uid() is null then raise exception 'Sign in with the invited email address'; end if;
  select * into inv from crew_invites where token = p_token for update;
  if inv.id is null or inv.accepted_at is not null or inv.revoked_at is not null or inv.expires_at <= now() then
    raise exception 'This invite is no longer valid';
  end if;
  -- The address comes from auth.users, never from the request or the profile.
  select u.email, u.email_confirmed_at into v_email, v_confirmed from auth.users u where u.id = auth.uid();
  if v_email is null or lower(v_email) <> inv.email then
    raise exception 'Sign in with the invited email address';
  end if;
  if v_confirmed is null then raise exception 'Confirm your email address before joining the crew'; end if;
  -- Same row lock confirm_clean() takes, so a booking cannot race the role change.
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null or me.role <> 'customer' then
    raise exception 'This account cannot accept a crew invite';
  end if;
  if exists (select 1 from jobs where customer_id = me.id) then
    raise exception 'This account already has bookings and cannot join the crew';
  end if;
  update profiles set role = 'crew', crew_active = true where id = me.id;
  update crew_invites set accepted_by = me.id, accepted_at = now() where id = inv.id;
end $$;

create function public.list_crew() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return jsonb_build_object(
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'full_name', p.full_name, 'email', u.email, 'phone', p.phone,
               'crew_active', p.crew_active, 'online', p.online,
               'jobs_completed', (select count(*) from jobs j where j.crew_id = p.id and j.status = 'completed'))
             order by p.full_name, p.id)
      from profiles p left join auth.users u on u.id = p.id
      where p.role = 'crew'), '[]'::jsonb),
    'invites', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'email', i.email, 'full_name', i.full_name,
               'created_at', i.created_at, 'expires_at', i.expires_at)
             order by i.created_at desc, i.id)
      from crew_invites i
      where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()), '[]'::jsonb));
end $$;

-- Deactivating takes the cleaner offline and (through is_crew) off the open-jobs board.
-- Jobs they already accepted stay assigned.
create function public.set_crew_active(p_user uuid, p_active boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_active is null then raise exception 'Choose active or inactive'; end if;
  update profiles set crew_active = p_active, online = case when p_active then online else false end
  where id = p_user and role = 'crew';
  if not found then raise exception 'Not a crew member'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 9. Demo vs live
-- ---------------------------------------------------------------------------
-- The seeding routine from 20261128000013 keeps its body as reset_demo_seed(); reset_demo()
-- now refuses to run in a live database and also undoes crew-management experiments made with
-- the shared demo owner account.
alter function public.reset_demo() rename to reset_demo_seed;

create function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  c_priya uuid := '55555555-5555-4555-8555-555555555555';
  c_owner uuid := '66666666-6666-4666-8666-666666666666';
  c_new uuid := '77777777-7777-4777-8777-777777777777';
begin
  -- A database finalised with go_live() is never a demo, whoever is asking.
  if (select live from app_settings where id = 1) is distinct from false then
    raise exception 'Demo account required';
  end if;
  if auth.uid() is null or auth.uid() not in (c_alex, c_crew, c_maria, c_dev, c_priya, c_owner, c_new) then
    raise exception 'Demo account required';
  end if;
  perform pg_advisory_xact_lock(784121); -- the lock reset_demo_seed() takes
  delete from crew_invites where invited_by = c_owner;
  update profiles set role = 'customer', crew_active = true
  where id in (c_alex, c_maria, c_dev, c_priya, c_new) and (role <> 'customer' or not crew_active);
  update profiles set role = 'crew', crew_active = true where id = c_crew;
  perform public.reset_demo_seed();
end $$;

-- Run once from the SQL editor (or with the service role) on a production database, after the
-- owner has signed up in the app:  select public.go_live('owner@example.com');
-- This is the only way anyone becomes an owner outside the demo seed. Safe to run again.
create function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
  v_email text := lower(trim(coalesce(p_owner_email, '')));
  v_owner uuid; v_confirmed timestamptz; n int;
begin
  -- Same lock as reset_demo(), so a reset cannot interleave with the switch.
  perform pg_advisory_xact_lock(784121);
  if v_email = '' or v_email like '%@clearsweep.demo' then
    raise exception 'Give the email address of the real owner account';
  end if;
  select count(*) into n from auth.users where lower(email) = v_email;
  if n = 0 then raise exception 'No account found for %. Sign up in the app first.', v_email; end if;
  if n > 1 then raise exception 'More than one account uses %', v_email; end if;
  select id, email_confirmed_at into v_owner, v_confirmed from auth.users where lower(email) = v_email;
  if v_confirmed is null then
    raise exception 'The account for % has not confirmed its email address yet', v_email;
  end if;

  -- Seeded demo data: jobs first (rooms, photos, payments, messages, entry notes cascade),
  -- then the accounts (profiles, identities and sessions cascade). Hubs, the rate card and
  -- the subscription plans are configuration and stay.
  delete from jobs where customer_id = any (demo_ids);
  delete from crew_invites where invited_by = any (demo_ids) or email like '%@clearsweep.demo';
  delete from auth.users where id = any (demo_ids) and email like '%@clearsweep.demo';

  update app_settings set live = true where id = 1;
  update profiles set role = 'owner', crew_active = true where id = v_owner;
  if not found then raise exception 'The account for % has no profile', v_email; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 10. Function privileges
-- ---------------------------------------------------------------------------
-- Signed-out visitors can call nothing except crew_invite_info().
revoke execute on all functions in schema public from public, anon;

-- Functions created above received this database's default grants; set them explicitly.
revoke execute on function public.job_people(uuid) from public, anon, authenticated;
revoke execute on function public.people_names(uuid[]) from public, anon, authenticated;
revoke execute on function public.set_job_access(uuid, text) from public, anon, authenticated;
revoke execute on function public.own_photo_ref(text) from public, anon, authenticated;
revoke execute on function public.can_view_photo(text) from public, anon, authenticated;
revoke execute on function public.invite_crew(text, text) from public, anon, authenticated;
revoke execute on function public.revoke_crew_invite(uuid) from public, anon, authenticated;
revoke execute on function public.crew_invite_info(uuid) from public, anon, authenticated;
revoke execute on function public.accept_crew_invite(uuid) from public, anon, authenticated;
revoke execute on function public.list_crew() from public, anon, authenticated;
revoke execute on function public.set_crew_active(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.go_live(text) from public, anon, authenticated;
revoke execute on function public.compute_quote(text, text, integer, integer, numeric, text[], text, double precision, double precision, timestamptz, text) from public, anon, authenticated;
revoke execute on function public.compute_quote_base(text, text, integer, integer, numeric, text[], text, double precision, double precision, timestamptz, text) from public, anon, authenticated;
revoke execute on function public.book_clean(text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) from public, anon, authenticated;
revoke execute on function public.book_clean_base(text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) from public, anon, authenticated;
revoke execute on function public.reset_demo() from public, anon, authenticated;
revoke execute on function public.reset_demo_seed() from public, anon, authenticated;

grant execute on function public.job_people(uuid) to authenticated;
grant execute on function public.people_names(uuid[]) to authenticated;
grant execute on function public.set_job_access(uuid, text) to authenticated;
grant execute on function public.can_view_photo(text) to authenticated; -- storage policy runs as the caller
grant execute on function public.invite_crew(text, text) to authenticated;
grant execute on function public.revoke_crew_invite(uuid) to authenticated;
grant execute on function public.crew_invite_info(uuid) to anon, authenticated;
grant execute on function public.accept_crew_invite(uuid) to authenticated;
grant execute on function public.list_crew() to authenticated;
grant execute on function public.set_crew_active(uuid, boolean) to authenticated;
grant execute on function public.reset_demo() to authenticated; -- refuses unless demo account + not live
-- No API role: go_live, own_photo_ref, compute_quote(_base), book_clean(_base), reset_demo_seed.
-- Unchanged from earlier migrations: book_job, cancel_job, update_rate_card, finalize_job,
-- auto_approve_due and the trigger functions stay revoked from authenticated.

-- Future functions start closed. New functions in public no longer receive the automatic
-- anon / authenticated grants, so every later migration must grant execute explicitly.
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated, public;

-- PostgreSQL's built-in EXECUTE-to-PUBLIC cannot be removed per schema with default privileges
-- (and removing it globally would also strip session-local helpers such as the pg_temp functions
-- the SQL tests use), so strip it from each function as it is created or replaced in public.
-- Explicit grants (authenticated, anon on crew_invite_info) are untouched.
create function public.lock_new_function() returns event_trigger
language plpgsql set search_path = '' as $$
declare o record;
begin
  for o in select * from pg_event_trigger_ddl_commands()
           where object_type in ('function', 'procedure') and schema_name = 'public' loop
    execute format('revoke execute on %s %s from public', o.object_type, o.object_identity);
  end loop;
end $$;
revoke execute on function public.lock_new_function() from public, anon, authenticated;
create event trigger clearsweep_lock_new_function on ddl_command_end
  when tag in ('CREATE FUNCTION', 'CREATE PROCEDURE')
  execute function public.lock_new_function();

-- ===== 20261129000016_pilot_hardening.sql =====
-- ClearSweep v0.4.0 — fixes from the independent phase 1 review.
-- B1 go_live leaves nothing behind from the public demo owner; B2 photo references must be
-- real uploads; B3 entry notes close when the job ends; table grants, rate-card validation.

-- ---------------------------------------------------------------------------
-- 1. Photo references must be the caller's own, already-uploaded object
-- ---------------------------------------------------------------------------
-- Anything else ('https://…' tracking pixels, never-uploaded paths, other schemes) is refused.
-- The illustration paths under /demo/ are accepted only while the database is a demo.
create or replace function public.own_photo_ref(p_url text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare prefix text := 'sb://job-photos/' || coalesce(auth.uid()::text, '-') || '/';
begin
  if p_url is null then return true; end if;
  if starts_with(p_url, '/demo/') then
    return not coalesce((select live from app_settings where id = 1), false);
  end if;
  if auth.uid() is null or not starts_with(p_url, prefix) or position('..' in p_url) > 0 then
    return false;
  end if;
  return exists (select 1 from storage.objects o
                 where o.bucket_id = 'job-photos' and o.name = substr(p_url, length('sb://job-photos/') + 1));
end $$;
revoke execute on function public.own_photo_ref(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Entry notes: the cleaner reads them only while working the job
-- ---------------------------------------------------------------------------
drop policy job_access_read on public.job_access;
create policy job_access_read on public.job_access for select to authenticated
  using ((select public.is_owner())
         or exists (select 1 from public.jobs j
                    where j.id = job_access.job_id
                      and (j.customer_id = (select auth.uid())
                           or (j.crew_id = (select auth.uid())
                               and j.status in ('accepted', 'in_progress', 'scope_adjustment_pending', 'touch_up')))));

create or replace function public.set_job_access(p_job_id uuid, p_notes text) returns void
language plpgsql security definer set search_path = public as $$
declare v_notes text := nullif(btrim(coalesce(p_notes, ''), E' \t\r\n'), ''); v_status text;
begin
  select status into v_status from jobs where id = p_job_id and customer_id = auth.uid();
  if v_status is null then raise exception 'Not your job'; end if;
  if v_notes is null then
    delete from job_access where job_id = p_job_id;
    return;
  end if;
  if v_status in ('completed', 'cancelled') then
    raise exception 'This clean is finished';
  end if;
  if char_length(v_notes) > 1000 then
    raise exception 'Entry instructions are limited to 1000 characters';
  end if;
  insert into job_access (job_id, notes) values (p_job_id, v_notes)
  on conflict (job_id) do update set notes = excluded.notes, updated_at = now();
end $$;

-- ---------------------------------------------------------------------------
-- 3. Rate card: refuse values that would produce nonsense quotes
-- ---------------------------------------------------------------------------
create function public.validate_rate_card(p jsonb) returns void
language plpgsql immutable set search_path = public as $$
declare r record; v numeric; e record;
begin
  for r in select * from (values
      ('deep_base', 1, 100000), ('per_100_sqft', 0, 10000), ('extra_bedroom', 0, 10000),
      ('extra_bathroom', 0, 10000), ('travel_per_mile', 0, 1000), ('travel_free_miles', 0, 500),
      ('base_sqft', 100, 20000), ('base_bedrooms', 0, 20), ('base_bathrooms', 0, 20),
      ('sqft_per_labor_hour', 50, 5000), ('move_out_mult', 1, 5), ('maintenance_ratio', 0.05, 1),
      ('travel_cleaner_share', 0, 1), ('deposit_pct', 0, 1), ('rush_pct', 0, 2),
      ('cleaner_pay_pct', 0, 1), ('cancel_free_hours', 0, 720), ('rush_hours', 0, 720),
      ('auto_approve_hours', 1, 720), ('max_service_miles', 1, 500)
    ) as t(key, lo, hi)
  loop
    if p ? r.key and jsonb_typeof(p -> r.key) <> 'null' then
      begin
        v := (p ->> r.key)::numeric;
      exception when others then
        raise exception 'Rate card: % must be a number', r.key;
      end;
      if v is null or v < r.lo or v > r.hi then
        raise exception 'Rate card: % must be between % and %', r.key, r.lo, r.hi;
      end if;
    end if;
  end loop;
  if p ? 'flooring_pct' then
    if jsonb_typeof(p -> 'flooring_pct') <> 'object' then raise exception 'Rate card: flooring_pct is malformed'; end if;
    for e in select key, value from jsonb_each(p -> 'flooring_pct') loop
      if jsonb_typeof(e.value) <> 'number' or (e.value)::text::numeric not between 0 and 2 then
        raise exception 'Rate card: flooring surcharge for % must be between 0 and 2', e.key;
      end if;
    end loop;
  end if;
  if p ? 'condition_mult' then
    if jsonb_typeof(p -> 'condition_mult') <> 'object' then raise exception 'Rate card: condition_mult is malformed'; end if;
    for e in select key, value from jsonb_each(p -> 'condition_mult') loop
      if jsonb_typeof(e.value) <> 'number' or (e.value)::text::numeric not between 0.5 and 5 then
        raise exception 'Rate card: condition multiplier for % must be between 0.5 and 5', e.key;
      end if;
    end loop;
  end if;
end $$;
revoke execute on function public.validate_rate_card(jsonb) from public, anon, authenticated;

create or replace function public.update_rate_card(p jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  perform public.validate_rate_card(p);
  update rate_card set
    deep_base = coalesce((p ->> 'deep_base')::numeric, deep_base),
    base_sqft = coalesce((p ->> 'base_sqft')::int, base_sqft),
    base_bedrooms = coalesce((p ->> 'base_bedrooms')::int, base_bedrooms),
    base_bathrooms = coalesce((p ->> 'base_bathrooms')::int, base_bathrooms),
    per_100_sqft = coalesce((p ->> 'per_100_sqft')::numeric, per_100_sqft),
    extra_bedroom = coalesce((p ->> 'extra_bedroom')::numeric, extra_bedroom),
    extra_bathroom = coalesce((p ->> 'extra_bathroom')::numeric, extra_bathroom),
    flooring_pct = coalesce(p -> 'flooring_pct', flooring_pct),
    condition_mult = coalesce(p -> 'condition_mult', condition_mult),
    move_out_mult = coalesce((p ->> 'move_out_mult')::numeric, move_out_mult),
    maintenance_ratio = coalesce((p ->> 'maintenance_ratio')::numeric, maintenance_ratio),
    sqft_per_labor_hour = coalesce((p ->> 'sqft_per_labor_hour')::int, sqft_per_labor_hour),
    travel_free_miles = coalesce((p ->> 'travel_free_miles')::numeric, travel_free_miles),
    travel_per_mile = coalesce((p ->> 'travel_per_mile')::numeric, travel_per_mile),
    travel_cleaner_share = coalesce((p ->> 'travel_cleaner_share')::numeric, travel_cleaner_share),
    deposit_pct = coalesce((p ->> 'deposit_pct')::numeric, deposit_pct),
    cancel_free_hours = coalesce((p ->> 'cancel_free_hours')::int, cancel_free_hours),
    rush_hours = coalesce((p ->> 'rush_hours')::int, rush_hours),
    rush_pct = coalesce((p ->> 'rush_pct')::numeric, rush_pct),
    cleaner_pay_pct = coalesce((p ->> 'cleaner_pay_pct')::numeric, cleaner_pay_pct),
    auto_approve_hours = coalesce((p ->> 'auto_approve_hours')::int, auto_approve_hours),
    max_service_miles = coalesce((p ->> 'max_service_miles')::numeric, max_service_miles),
    updated_at = now(), updated_by = auth.uid()
  where id = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Tables are written only through functions
-- ---------------------------------------------------------------------------
revoke all on all tables in schema public from anon, authenticated;
grant select on all tables in schema public to authenticated;
grant insert (job_id, sender_id, content) on public.messages to authenticated;
grant update (full_name, phone, address, lat, lng, crew_radius_miles) on public.profiles to authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Production switch-over
-- ---------------------------------------------------------------------------
-- Run immediately after migrating a production database, before the site is reachable:
-- nobody can sign in to the seeded demo accounts afterwards.
create function public.lock_demo_accounts() returns integer
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update auth.users
     set encrypted_password = extensions.crypt(gen_random_uuid()::text || gen_random_uuid()::text, extensions.gen_salt('bf')),
         banned_until = 'infinity'
   where email like '%@clearsweep.demo';
  get diagnostics n = row_count;
  delete from auth.sessions where user_id in (select id from auth.users where email like '%@clearsweep.demo');
  return n;
end $$;
revoke execute on function public.lock_demo_accounts() from public, anon, authenticated;

-- go_live now also undoes anything done through the demo accounts while they existed:
-- every other crew/owner role, every invite, rate-card edits, extra hubs, demo-crew assignments.
create or replace function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
  seed_hub constant uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  v_email text := lower(trim(coalesce(p_owner_email, '')));
  v_owner uuid; v_confirmed timestamptz; n int;
begin
  perform pg_advisory_xact_lock(784121);
  if v_email = '' or v_email like '%@clearsweep.demo' then
    raise exception 'Give the email address of the real owner account';
  end if;
  select count(*) into n from auth.users where lower(email) = v_email;
  if n = 0 then raise exception 'No account found for %. Sign up in the app first.', v_email; end if;
  if n > 1 then raise exception 'More than one account uses %', v_email; end if;
  select id, email_confirmed_at into v_owner, v_confirmed from auth.users where lower(email) = v_email;
  if v_confirmed is null then
    raise exception 'The account for % has not confirmed its email address yet', v_email;
  end if;

  if (select live from app_settings where id = 1) then
    if exists (select 1 from profiles where id = v_owner and role = 'owner') then return; end if;
    raise exception 'This database is already live with a different owner';
  end if;

  delete from jobs where customer_id = any (demo_ids);
  update jobs set crew_id = null, status = 'open', accepted_at = null
   where crew_id is not null and status not in ('completed', 'cancelled');
  delete from crew_invites where true;
  delete from auth.users where id = any (demo_ids) and email like '%@clearsweep.demo';
  update profiles set role = 'customer', crew_active = true, online = false
   where role <> 'customer' and id <> v_owner;

  delete from hubs where id <> seed_hub;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (seed_hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true)
  on conflict (id) do update set name = excluded.name, operator = excluded.operator, address = excluded.address,
    lat = excluded.lat, lng = excluded.lng, free_radius_miles = excluded.free_radius_miles, active = true;
  update rate_card set (deep_base, base_sqft, base_bedrooms, base_bathrooms, per_100_sqft, extra_bedroom, extra_bathroom, flooring_pct, condition_mult, move_out_mult, maintenance_ratio, sqft_per_labor_hour, travel_free_miles, travel_per_mile, travel_cleaner_share, deposit_pct, cancel_free_hours, rush_hours, rush_pct, cleaner_pay_pct, auto_approve_hours, max_service_miles) = (default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default),
    updated_at = now(), updated_by = null
   where id = 1;

  update app_settings set live = true where id = 1;
  update profiles set role = 'owner', crew_active = true where id = v_owner;
  if not found then raise exception 'The account for % has no profile', v_email; end if;
end $$;
revoke execute on function public.go_live(text) from public, anon, authenticated;

-- ===== 20261130000017_pilot_operations.sql =====
-- ClearSweep v0.5.0 — pilot operations: owner dispatch and job tools, recurring visits,
-- notifications (in-app rows + optional push / email hand-off).
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-phase2.md ("Database").
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 12 grants the app's RPCs.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column visit_weekday smallint
    constraint profiles_visit_weekday_range check (visit_weekday between 0 and 6),
  add column visit_window text
    constraint profiles_visit_window_check check (visit_window in ('morning', 'midday', 'afternoon', 'evening')),
  add column recurring_paused boolean not null default false,
  add column notify_email boolean not null default true,
  add column notify_push boolean not null default true;
comment on column public.profiles.visit_weekday is 'Preferred recurring-visit weekday, 0 = Sunday … 6 = Saturday';
comment on column public.profiles.visit_window is 'Preferred arrival window (America/Detroit): morning 8–11, midday 11–14, afternoon 14–17, evening 17–20';

-- The visit preference changes only through set_visit_preference(); the two delivery switches
-- are ordinary self-service settings.
grant update (notify_email, notify_push) on public.profiles to authenticated;

alter table public.subscription_plans
  add column cadence_days integer not null default 28
    constraint subscription_plans_cadence_days_check check (cadence_days between 1 and 366);
update public.subscription_plans
   set cadence_days = case id when 'essential' then 28 when 'plus' then 14 when 'premium' then 7 end
 where id in ('essential', 'plus', 'premium');

alter table public.jobs add column auto_generated boolean not null default false;

-- ---------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------
-- The owner's private note on a job. Never visible to the customer or the cleaner.
create table public.job_owner_notes (
  job_id uuid primary key references public.jobs (id) on delete cascade,
  note text not null check (char_length(note) between 1 and 2000),
  updated_at timestamptz not null default now()
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  job_id uuid references public.jobs (id) on delete cascade,
  kind text not null,
  title text not null check (char_length(title) between 1 and 80),
  body text not null check (char_length(body) <= 240),
  channels text[] not null check (channels <@ array['inapp', 'push', 'email']),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  delivered_at timestamptz,
  delivery_error text
);
create index notifications_user_created_idx on public.notifications (user_id, created_at desc);
create index notifications_job_idx on public.notifications (job_id);
create index notifications_undelivered_idx on public.notifications (created_at) where delivered_at is null;
-- "Once" for the two reminders sent by notify_due().
create unique index notifications_once_idx on public.notifications (user_id, job_id, kind)
  where kind in ('review_reminder', 'visit_reminder');

-- Web-push endpoints. No API role reads this table; the dispatch route uses the service role.
create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id, created_at);

alter table public.job_owner_notes enable row level security;
alter table public.notifications enable row level security;
alter table public.push_subscriptions enable row level security;

revoke all on public.job_owner_notes, public.notifications, public.push_subscriptions from anon, authenticated, public;
grant select on public.job_owner_notes, public.notifications to authenticated;
grant select, update on public.notifications to service_role;
grant select, delete on public.push_subscriptions to service_role;

create policy job_owner_notes_owner_read on public.job_owner_notes for select to authenticated
  using ((select public.is_owner()));
create policy notifications_read_own on public.notifications for select to authenticated
  using (user_id = (select auth.uid()));
-- push_subscriptions: RLS on and no policy, so nothing is readable even if a grant slips in.

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications') then
    alter publication supabase_realtime add table public.notifications;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Notifications: the writer and its wording helpers (internal)
-- ---------------------------------------------------------------------------
-- The only writer of notifications. It never raises: a notification must not be able to block
-- a booking. A recipient whose profile is gone (account being deleted) is skipped.
create function public.notify(
  p_user uuid, p_kind text, p_title text, p_body text, p_job uuid,
  p_channels text[] default '{inapp,push,email}'
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_kind is null then return; end if;
  insert into notifications (user_id, job_id, kind, title, body, channels)
  select p_user, p_job, p_kind, left(coalesce(nullif(btrim(p_title), ''), 'ClearSweep'), 80),
         left(coalesce(p_body, ''), 240), coalesce(p_channels, '{inapp,push,email}')
  where exists (select 1 from profiles where id = p_user)
    and (p_job is null or exists (select 1 from jobs where id = p_job))
  on conflict do nothing;
exception when others then
  raise warning 'clearsweep: notification % not written (%)', p_kind, sqlerrm;
end $$;

-- "Tue, Dec 1 at 9:00 AM" in the business's time zone.
create function public.notify_when(p_at timestamptz) returns text
language sql stable set search_path = public as $$
  select to_char(p_at at time zone 'America/Detroit', 'Dy, Mon FMDD "at" FMHH12:MI AM');
$$;

create function public.notify_job_label(p_booking_type text, p_tier text) returns text
language sql immutable set search_path = public as $$
  select case when p_tier = 'move_out' then 'move-out clean'
              when p_tier = 'deep' then 'deep clean'
              when p_booking_type = 'subscription_maintenance' then 'maintenance clean'
              else 'standard clean' end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Notification triggers
-- ---------------------------------------------------------------------------
-- Written by triggers so that no code path (RPC, cron, SQL editor) can forget them. Bodies
-- never carry entry notes, street addresses or message text; payout figures go to the
-- cleaner only.
create function public.jobs_notify_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_label text; v_when text; v_customer text; r record;
begin
  begin
    v_label := public.notify_job_label(new.booking_type, new.service_tier);
    v_when := public.notify_when(new.scheduled_window);
    if new.status = 'open' then
      select full_name into v_customer from profiles where id = new.customer_id;
      for r in select id from profiles where role = 'crew' and crew_active order by id loop
        perform public.notify(r.id, 'job_available', 'New clean available',
          format('A %s on %s is open. Claim it in the app.', v_label, v_when), new.id, '{inapp,push}');
      end loop;
      for r in select id from profiles where role = 'owner' order by id loop
        perform public.notify(r.id, 'job_booked',
          case when new.auto_generated then 'Recurring visit scheduled' else 'New booking' end,
          format(case when new.auto_generated then 'A %2$s for %1$s was scheduled for %3$s.'
                      else '%1$s booked a %2$s for %3$s.' end,
                 coalesce(nullif(v_customer, ''), 'A customer'), v_label, v_when), new.id);
      end loop;
    end if;
    if new.auto_generated then
      perform public.notify(new.customer_id, 'visit_scheduled', 'Your next visit is scheduled',
        format('Your regular clean is set for %s. You can change the time in the app.', v_when), new.id);
    end if;
  exception when others then
    raise warning 'clearsweep: job notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

create function public.jobs_notify_update() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_actor uuid; v_actor_owner boolean := false;
  v_label text; v_when text; v_customer text; v_crew text; v_prev_crew text; r record;
begin
  begin
    v_actor := auth.uid();
    if v_actor is not null then
      v_actor_owner := exists (select 1 from profiles where id = v_actor and role = 'owner');
    end if;
    v_label := public.notify_job_label(new.booking_type, new.service_tier);
    v_when := public.notify_when(new.scheduled_window);
    select coalesce(nullif(full_name, ''), 'The customer') into v_customer from profiles where id = new.customer_id;
    select coalesce(nullif(full_name, ''), 'Your cleaner') into v_crew from profiles where id = new.crew_id;
    v_customer := coalesce(v_customer, 'The customer');
    v_crew := coalesce(v_crew, 'Your cleaner');

    -- Cancelled: by the customer (cancel_job), or by the owner (owner_cancel_job, no-show).
    if new.status = 'cancelled' and old.status <> 'cancelled' then
      perform public.notify(new.crew_id, 'job_cancelled', 'A clean was cancelled',
        format('The %s on %s was cancelled.', v_label, v_when), new.id);
      if not v_actor_owner then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_cancelled', 'A clean was cancelled',
            format('%s cancelled the %s on %s.', v_customer, v_label, v_when), new.id);
        end loop;
      end if;
      if v_actor is distinct from new.customer_id then
        perform public.notify(new.customer_id, 'job_cancelled', 'Your clean was cancelled',
          format('Your %s on %s was cancelled.%s', v_label, v_when,
                 case when exists (select 1 from payments where job_id = new.id and kind = 'refund')
                      then ' Your deposit will be refunded.' else ' Message us if you have any questions.' end), new.id);
      end if;
      return null;
    end if;

    if new.status = 'completed' and old.status <> 'completed' then
      perform public.notify(new.customer_id, 'job_completed', 'Your clean is complete',
        format('Your %s is approved and complete. Thank you!', v_label), new.id);
      perform public.notify(new.crew_id, 'job_paid_out', 'Clean approved',
        format('The %s on %s was approved. Your payout is $%s.', v_label, v_when,
               to_char(new.crew_payout, 'FM999,990.00')), new.id, '{inapp,push}');
      return null;
    end if;

    -- Claimed, assigned, reassigned, unassigned or handed back.
    if old.crew_id is distinct from new.crew_id then
      if old.crew_id is not null then
        if new.crew_id is null and v_actor = old.crew_id then
          select coalesce(nullif(full_name, ''), 'A cleaner') into v_prev_crew from profiles where id = old.crew_id;
          for r in select id from profiles where role = 'owner' order by id loop
            perform public.notify(r.id, 'job_released', 'A cleaner handed back a clean',
              format('%s handed back the %s on %s. It is open again.', coalesce(v_prev_crew, 'A cleaner'), v_label, v_when), new.id);
          end loop;
        else
          perform public.notify(old.crew_id, 'job_unassigned', 'A clean was taken off your schedule',
            format('The %s on %s is no longer assigned to you.', v_label, v_when), new.id);
        end if;
      end if;
      if new.crew_id is not null then
        if old.crew_id is null then
          perform public.notify(new.customer_id, 'crew_assigned', 'Your cleaner is confirmed',
            format('%s will take care of your %s on %s.', v_crew, v_label, v_when), new.id);
        else
          perform public.notify(new.customer_id, 'crew_changed', 'Your cleaner changed',
            format('%s will now take care of your %s on %s.', v_crew, v_label, v_when), new.id);
        end if;
        -- A claim (accept_job) is the cleaner's own action; an assignment is somebody else's.
        if v_actor is distinct from new.crew_id then
          perform public.notify(new.crew_id, 'job_assigned', 'You have a new clean',
            format('You were assigned a %s on %s.', v_label, v_when), new.id);
        end if;
      end if;
    end if;

    if old.status is distinct from new.status then
      if old.status = 'accepted' and new.status = 'in_progress' then
        perform public.notify(new.customer_id, 'job_started', 'Your clean has started',
          format('%s has started your %s.', v_crew, v_label), new.id, '{inapp,push}');
      elsif new.status = 'pending_review' then
        perform public.notify(new.customer_id, 'review_ready', 'Your clean is ready to review',
          format('Look over the photos, then approve or ask for a touch-up.%s',
                 case when new.auto_approve_at is not null
                      then format(' It is approved automatically on %s.', public.notify_when(new.auto_approve_at))
                      else '' end), new.id);
      elsif new.status = 'touch_up' then
        perform public.notify(new.crew_id, 'touch_up_requested', 'Touch-up requested',
          format('The customer flagged rooms on the %s. Check their notes and retake the After photos.', v_label), new.id);
      end if;
    end if;

    if (old.scheduled_window is distinct from new.scheduled_window or old.scheduled_end is distinct from new.scheduled_end)
       and new.status not in ('cancelled', 'completed') then
      if v_actor is distinct from new.customer_id then
        perform public.notify(new.customer_id, 'job_rescheduled', 'Your clean was rescheduled',
          format('Your %s is now on %s.', v_label, v_when), new.id);
      end if;
      if v_actor is distinct from new.crew_id then
        perform public.notify(new.crew_id, 'job_rescheduled', 'A clean was rescheduled',
          format('The %s for %s moved to %s.', v_label, v_customer, v_when), new.id);
      end if;
      if v_actor = new.customer_id then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_rescheduled', 'A clean was rescheduled',
            format('%s moved the %s to %s.', v_customer, v_label, v_when), new.id);
        end loop;
      end if;
    end if;
  exception when others then
    raise warning 'clearsweep: job notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

create function public.scope_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if tg_op = 'INSERT' then
      if new.status = 'pending' then
        perform public.notify(j.customer_id, 'scope_requested', 'Your cleaner asked for a change',
          'Your cleaner proposed a change to the price and time of your clean. Review it in the app.', j.id);
      end if;
    elsif old.status = 'pending' and new.status in ('approved', 'rejected') then
      perform public.notify(j.crew_id, 'scope_answered',
        case when new.status = 'approved' then 'Scope change approved' else 'Scope change declined' end,
        case when new.status = 'approved' then 'The customer approved your proposed change. You can carry on.'
             else 'The customer declined your proposed change. The original scope stands.' end,
        j.id, '{inapp,push}');
    end if;
  exception when others then
    raise warning 'clearsweep: scope notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- Chat: tell the other participant, at most once per 10 minutes while they have not read it.
-- The message text is never copied into the notification (it may hold a door code).
create function public.messages_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; v_to uuid; v_from text;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if new.sender_id = j.customer_id then v_to := j.crew_id;
    elsif new.sender_id = j.crew_id then v_to := j.customer_id;
    end if;
    if v_to is null or v_to = new.sender_id then return null; end if;
    if exists (select 1 from notifications n
               where n.user_id = v_to and n.job_id = j.id and n.kind = 'new_message'
                 and n.read_at is null and n.created_at > now() - interval '10 minutes') then
      return null;
    end if;
    select coalesce(nullif(full_name, ''), 'Someone') into v_from from profiles where id = new.sender_id;
    perform public.notify(v_to, 'new_message', 'New message',
      format('%s sent you a message about the clean on %s.', coalesce(v_from, 'Someone'), public.notify_when(j.scheduled_window)),
      j.id, '{inapp,push}');
  exception when others then
    raise warning 'clearsweep: message notification skipped (%)', sqlerrm;
  end;
  return null;
end $$;

create trigger jobs_notify_insert after insert on public.jobs
  for each row execute function public.jobs_notify_insert();
create trigger jobs_notify_update after update on public.jobs
  for each row
  when (old.status is distinct from new.status or old.crew_id is distinct from new.crew_id
        or old.scheduled_window is distinct from new.scheduled_window
        or old.scheduled_end is distinct from new.scheduled_end)
  execute function public.jobs_notify_update();
create trigger scope_notify_insert after insert on public.scope_adjustments
  for each row execute function public.scope_notify();
create trigger scope_notify_update after update on public.scope_adjustments
  for each row when (old.status is distinct from new.status) execute function public.scope_notify();
create trigger messages_notify after insert on public.messages
  for each row execute function public.messages_notify();

-- ---------------------------------------------------------------------------
-- 5. Notifications: reading, reminders, push subscriptions
-- ---------------------------------------------------------------------------
create function public.mark_notifications_read(p_ids uuid[] default null) returns integer
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update notifications set read_at = now()
  where user_id = auth.uid() and read_at is null and (p_ids is null or id = any (p_ids));
  get diagnostics n = row_count;
  return n;
end $$;

-- Cron, every 10 minutes. Each reminder goes out once per person and job
-- (notifications_once_idx); returns how many were written.
create function public.notify_due() returns integer
language plpgsql security definer set search_path = public as $$
declare j record; n int := 0; k int;
begin
  for j in
    select id, customer_id, auto_approve_at from jobs
    where status = 'pending_review' and auto_approve_at > now() and auto_approve_at <= now() + interval '4 hours'
    order by id
  loop
    if not exists (select 1 from notifications where user_id = j.customer_id and job_id = j.id and kind = 'review_reminder') then
      perform public.notify(j.customer_id, 'review_reminder', 'Reminder: review your clean',
        format('Your clean is approved automatically on %s unless you review it first.', public.notify_when(j.auto_approve_at)), j.id);
      select count(*) into k from notifications where user_id = j.customer_id and job_id = j.id and kind = 'review_reminder';
      n := n + k;
    end if;
  end loop;
  for j in
    select id, customer_id, crew_id, scheduled_window, booking_type, service_tier from jobs
    where status = 'accepted' and scheduled_window > now() and scheduled_window <= now() + interval '24 hours'
    order by id
  loop
    if not exists (select 1 from notifications where user_id = j.customer_id and job_id = j.id and kind = 'visit_reminder') then
      perform public.notify(j.customer_id, 'visit_reminder', 'Your clean is coming up',
        format('Your %s is scheduled for %s.', public.notify_job_label(j.booking_type, j.service_tier), public.notify_when(j.scheduled_window)), j.id);
      select count(*) into k from notifications where user_id = j.customer_id and job_id = j.id and kind = 'visit_reminder';
      n := n + k;
    end if;
    if j.crew_id is not null
       and not exists (select 1 from notifications where user_id = j.crew_id and job_id = j.id and kind = 'visit_reminder') then
      perform public.notify(j.crew_id, 'visit_reminder', 'Upcoming clean',
        format('You have a %s on %s.', public.notify_job_label(j.booking_type, j.service_tier), public.notify_when(j.scheduled_window)), j.id);
      select count(*) into k from notifications where user_id = j.crew_id and job_id = j.id and kind = 'visit_reminder';
      n := n + k;
    end if;
  end loop;
  return n;
end $$;

-- Upsert by endpoint: a browser that signs in as somebody else moves its subscription to them.
-- Ten devices per person; the oldest gives way to the newest.
create function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is null or not exists (select 1 from profiles where id = me) then raise exception 'Sign in first'; end if;
  if p_endpoint is null or left(p_endpoint, 8) <> 'https://' or char_length(p_endpoint) not between 12 and 2000
     or p_endpoint ~ '[[:space:]]'
     or coalesce(char_length(p_p256dh), 0) not between 1 and 300
     or coalesce(char_length(p_auth), 0) not between 1 and 300 then
    raise exception 'Invalid push subscription';
  end if;
  perform 1 from profiles where id = me for update; -- one save at a time per person
  insert into push_subscriptions (user_id, endpoint, p256dh, auth)
  values (me, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
  delete from push_subscriptions
  where user_id = me
    and id in (select id from push_subscriptions where user_id = me
               order by created_at desc, id offset 10);
end $$;

create function public.delete_push_subscription(p_endpoint text) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
end $$;

-- ---------------------------------------------------------------------------
-- 6. Dispatch: the owner assigns, cleaners still claim (accept_job is unchanged)
-- ---------------------------------------------------------------------------
create function public.assign_job(p_job_id uuid, p_crew_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean has already started'; end if;
  if p_crew_id is null then
    update jobs set crew_id = null, status = 'open', accepted_at = null
    where id = v_job.id and (crew_id is not null or status <> 'open');
    return;
  end if;
  -- Share lock: set_crew_active() cannot deactivate this cleaner between the check and the write.
  perform 1 from profiles where id = p_crew_id and role = 'crew' and crew_active for share;
  if not found then raise exception 'Choose an active crew member'; end if;
  update jobs set crew_id = p_crew_id, status = 'accepted', accepted_at = now()
  where id = v_job.id and (crew_id is distinct from p_crew_id or status <> 'accepted');
end $$;

create function public.release_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update jobs set crew_id = null, status = 'open', accepted_at = null
  where id = p_job_id and crew_id = auth.uid() and status = 'accepted';
  if not found then raise exception 'You can only hand back a clean before it starts'; end if;
end $$;

create function public.list_assignable_crew()
returns table (id uuid, full_name text, online boolean, active_jobs integer)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return query
    select p.id, p.full_name, p.online,
           (select count(*)::integer from jobs j
            where j.crew_id = p.id and j.status not in ('completed', 'cancelled'))
    from profiles p
    where p.role = 'crew' and p.crew_active
    order by p.full_name, p.id;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Owner tools: reschedule, cancel, no-show, private note
-- ---------------------------------------------------------------------------
-- The owner may move any open / accepted clean. The customer may move their own while both
-- the current window (free-cancellation hours quoted at booking) and the new one (rush hours)
-- are far enough away. The price and the assigned cleaner do not change.
create function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or not (v_owner or v_job.customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be rescheduled'; end if;
  if p_window is null or p_window <= now() or p_end is null or p_end <= p_window then
    raise exception 'Choose a new arrival window';
  end if;
  if not v_owner then
    select rush_hours into v_rush from rate_card where id = 1;
    if v_job.scheduled_window < now() + make_interval(secs => 3600 * coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48))
       or p_window < now() + make_interval(hours => coalesce(v_rush, 24)) then
      raise exception 'Too close to the start to change online — message us instead';
    end if;
  end if;
  update jobs set scheduled_window = p_window, scheduled_end = p_end
  where id = v_job.id and (scheduled_window is distinct from p_window or scheduled_end is distinct from p_end);
  -- A reminder already sent for the old time must not stop the one for the new time.
  if p_window > now() + interval '24 hours' then
    delete from notifications where job_id = v_job.id and kind = 'visit_reminder';
  end if;
end $$;

-- Shared by owner_cancel_job() and report_no_show(): the money side is exactly cancel_job()'s.
-- The caller holds the row lock on the job.
create function public.owner_close_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  insert into payments (job_id, customer_id, amount, kind)
  values (v_job.id, v_job.customer_id, case when p_refund then -v_job.deposit_amount else v_job.deposit_amount end,
          case when p_refund then 'refund' else 'forfeit' end);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason, auto_approve_at = null
  where id = v_job.id;
  return jsonb_build_object('refunded', p_refund, 'deposit', v_job.deposit_amount);
end $$;

create function public.owner_cancel_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if v_job.status in ('completed', 'cancelled') then raise exception 'This clean is already finished or cancelled'; end if;
  if p_refund is null then raise exception 'Choose whether to refund the deposit'; end if;
  return public.owner_close_job(v_job.id, p_refund, nullif(left(btrim(coalesce(p_reason, '')), 500), ''));
end $$;

create function public.report_no_show(p_job_id uuid, p_who text) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_line text;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_who is null or p_who not in ('crew', 'customer') then raise exception 'Choose crew or customer'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if p_who = 'crew' then
    if v_job.status <> 'accepted' or v_job.crew_id is null then
      raise exception 'A crew no-show can only be reported on an assigned clean that has not started';
    end if;
    v_line := 'Crew no-show: ' || coalesce((select nullif(full_name, '') from profiles where id = v_job.crew_id), 'unknown');
    insert into job_owner_notes (job_id, note) values (v_job.id, v_line)
    on conflict (job_id) do update
      set note = left(job_owner_notes.note, 2000 - char_length(excluded.note) - 1) || E'\n' || excluded.note,
          updated_at = now();
    update jobs set crew_id = null, status = 'open', accepted_at = null where id = v_job.id;
  else
    if v_job.status not in ('accepted', 'in_progress') then
      raise exception 'A customer no-show can only be reported on an assigned or started clean';
    end if;
    perform public.owner_close_job(v_job.id, false, 'Customer no-show');
  end if;
end $$;

create function public.set_owner_note(p_job_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare v_note text := nullif(btrim(coalesce(p_note, ''), E' \t\r\n'), '');
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if not exists (select 1 from jobs where id = p_job_id) then raise exception 'Job not found'; end if;
  if v_note is null then
    delete from job_owner_notes where job_id = p_job_id;
    return;
  end if;
  if char_length(v_note) > 2000 then raise exception 'Notes are limited to 2000 characters'; end if;
  insert into job_owner_notes (job_id, note) values (p_job_id, v_note)
  on conflict (job_id) do update set note = excluded.note, updated_at = now();
end $$;

-- ---------------------------------------------------------------------------
-- 8. Recurring visits
-- ---------------------------------------------------------------------------
-- NULL for p_weekday / p_window keeps the stored value (so pause / resume needs nothing else).
create function public.set_visit_preference(p_weekday smallint, p_window text, p_paused boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from profiles
                 where id = auth.uid() and role = 'customer' and subscription_status = 'active') then
    raise exception 'This needs an active subscription';
  end if;
  if p_weekday is not null and p_weekday not between 0 and 6 then raise exception 'Choose a day of the week'; end if;
  if p_window is not null and p_window not in ('morning', 'midday', 'afternoon', 'evening') then
    raise exception 'Choose a time of day';
  end if;
  update profiles set visit_weekday = coalesce(p_weekday, visit_weekday),
                      visit_window = coalesce(p_window, visit_window),
                      recurring_paused = coalesce(p_paused, false)
  where id = auth.uid();
end $$;

-- The later of (last visit + cadence) and (today + 3 days), moved forward to the weekday.
create function public.next_visit_date(p_last date, p_cadence_days integer, p_weekday integer, p_today date) returns date
language sql immutable set search_path = public as $$
  select d + ((p_weekday - extract(dow from d)::integer + 7) % 7)
  from (select greatest(p_last + p_cadence_days, p_today + 3) as d) s;
$$;

-- Cron, daily. Books the next maintenance visit for every active subscriber who has a visit
-- preference, is not paused, has a completed baseline and has no upcoming maintenance visit,
-- once that visit is within 14 days. Runs with no signed-in user, so it writes the job, its
-- rooms and the deposit itself instead of going through confirm_clean() / book_clean().
-- A visit the customer (or owner) cancelled keeps its place in the cadence: the next run does
-- not book the same visit again.
create function public.generate_recurring_visits() returns integer
language plpgsql security definer set search_path = public as $$
declare
  tz constant text := 'America/Detroit';
  v_today date := (now() at time zone tz)::date;
  c record; me profiles%rowtype; b jobs%rowtype; q jsonb;
  v_cadence integer; v_last date; v_date date; v_start timestamp; w timestamptz; e timestamptz;
  v_job uuid; n integer := 0;
begin
  perform pg_advisory_xact_lock(784122); -- cron and the owner's button never overlap
  for c in
    select p.id from profiles p
    where p.role = 'customer' and p.subscription_status = 'active' and not p.recurring_paused
      and p.visit_weekday is not null and p.visit_window is not null and p.baseline_job_id is not null
    order by p.id
  loop
    begin
      -- Same row lock book_clean() takes: a booking in flight finishes first.
      select * into me from profiles where id = c.id for update;
      select cadence_days into v_cadence from subscription_plans where id = me.subscription_plan;
      select * into b from jobs where id = me.baseline_job_id and customer_id = me.id and status = 'completed';
      continue when me.role <> 'customer' or me.subscription_status <> 'active' or me.recurring_paused
                 or me.visit_weekday is null or me.visit_window is null
                 or v_cadence is null or b.id is null
                 or me.lat is null or me.lng is null or coalesce(btrim(me.address), '') = '';
      continue when exists (select 1 from jobs j
                            where j.customer_id = me.id and j.booking_type = 'subscription_maintenance'
                              and j.scheduled_window > now() and j.status not in ('cancelled', 'completed'));

      select max((j.scheduled_window at time zone tz)::date) into v_last from jobs j
      where j.customer_id = me.id and j.booking_type = 'subscription_maintenance'
        and (j.status <> 'cancelled' or j.auto_generated);
      v_last := coalesce(v_last, (b.scheduled_window at time zone tz)::date);
      v_date := public.next_visit_date(v_last, v_cadence, me.visit_weekday, v_today);
      continue when v_date > v_today + 14;

      v_start := v_date + make_interval(hours => case me.visit_window
                   when 'morning' then 8 when 'midday' then 11 when 'afternoon' then 14 else 17 end);
      w := v_start at time zone tz;
      e := (v_start + interval '3 hours') at time zone tz;

      -- No window is passed to the quote: a visit nobody asked to hurry never carries a rush fee.
      q := public.compute_quote('subscription_maintenance', 'standard',
             coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms),
             coalesce(me.home_bathrooms, b.bathrooms), coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'),
             'light', me.lat, me.lng, null, me.subscription_plan);
      continue when (q ->> 'serviceable')::boolean is not true;

      insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
        estimated_price, estimated_duration_mins, crew_payout, credits_redeemed, address, lat, lng,
        hub_id, distance_miles, clean_subtotal, travel_fee, travel_fee_cleaner, rush, rush_fee, deposit_amount,
        sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, auto_generated)
      values (me.id, 'subscription_maintenance', q ->> 'tier', w, e,
        (q ->> 'total')::numeric, round((q ->> 'labor_hours')::numeric * 60), (q ->> 'crew_payout')::numeric, 0,
        me.address, me.lat, me.lng,
        nullif(q ->> 'hub_id', '')::uuid, (q ->> 'distance_miles')::numeric, (q ->> 'clean_subtotal')::numeric,
        (q ->> 'travel_fee')::numeric, (q ->> 'travel_fee_cleaner')::numeric, (q ->> 'rush')::boolean, (q ->> 'rush_fee')::numeric,
        (q ->> 'deposit')::numeric,
        coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms), coalesce(me.home_bathrooms, b.bathrooms),
        coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'), 'light',
        (q ->> 'labor_hours')::numeric, me.subscription_plan, q, true)
      returning id into v_job;

      -- Photo values are references already stored on the baseline job; they are copied as is
      -- and stay viewable through can_view_photo() because this job now references them.
      insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_photo_url)
      select v_job, r.room_name, r.sort_order, r.room_type, public.room_checkpoints(r.room_type, 'standard'),
             coalesce(r.crew_after_photo_url, r.customer_photo_url)
      from job_rooms r where r.job_id = b.id order by r.sort_order, r.id;

      insert into payments (job_id, customer_id, amount, kind)
      values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit');
      n := n + 1;
    exception when others then
      -- One customer's bad data must not stop everybody else's visits.
      raise warning 'clearsweep: recurring visit for % skipped (%)', c.id, sqlerrm;
    end;
  end loop;
  return n;
end $$;

create function public.generate_recurring_now() returns integer
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return public.generate_recurring_visits();
end $$;

-- ---------------------------------------------------------------------------
-- 9. Delivery hand-off (push / email are sent by the app's /api/notify/dispatch route)
-- ---------------------------------------------------------------------------
-- Schema `private` is not exposed by the API and no API role may use it.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table private.notify_config (
  id integer primary key check (id = 1),
  dispatch_url text,
  secret text
);
revoke all on private.notify_config from public, anon, authenticated;

-- Run from the SQL editor:  select private.set_notify_config('https://<app>/api/notify/dispatch', '<NOTIFY_SECRET>');
-- Both NULL switches the hand-off off again.
create function private.set_notify_config(p_url text, p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_url is null and p_secret is null then
    delete from private.notify_config where id = 1;
    return;
  end if;
  if p_url is null or p_url !~ '^https://[^[:space:]]+$' then
    raise exception 'The dispatch URL must start with https://';
  end if;
  if p_secret is null or char_length(p_secret) < 16 then
    raise exception 'Use a secret of at least 16 characters';
  end if;
  insert into private.notify_config (id, dispatch_url, secret) values (1, p_url, p_secret)
  on conflict (id) do update set dispatch_url = excluded.dispatch_url, secret = excluded.secret;
end $$;

-- Asks the app to deliver what is waiting. Does nothing (and never raises) unless the config
-- row is set and pg_net is installed; net.http_post is reached through dynamic SQL so this
-- migration applies without the extension. True when a request was queued.
create function private.kick_dispatch() returns boolean
language plpgsql security definer set search_path = '' as $$
declare cfg private.notify_config%rowtype;
begin
  select * into cfg from private.notify_config where id = 1;
  if cfg.dispatch_url is null or cfg.secret is null or to_regnamespace('net') is null then
    return false;
  end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3)'
    using cfg.dispatch_url,
          jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', cfg.secret),
          '{}'::jsonb;
  return true;
exception when others then
  raise warning 'clearsweep: notification hand-off failed (%)', sqlerrm;
  return false;
end $$;

-- Statement-level: one request per transaction is enough, the route drains everything waiting.
create function private.notifications_kick() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_xid text := pg_catalog.pg_current_xact_id()::text;
begin
  if current_setting('clearsweep.dispatch_xid', true) is distinct from v_xid then
    if private.kick_dispatch() then
      perform set_config('clearsweep.dispatch_xid', v_xid, true);
    end if;
  end if;
  return null;
exception when others then
  return null;
end $$;

-- Cron, every 5 minutes: retry while something from the last day is still undelivered.
create function private.flush_notifications() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.notifications
             where delivered_at is null and created_at < now() - interval '1 minute'
               and created_at > now() - interval '24 hours') then
    return private.kick_dispatch();
  end if;
  return false;
end $$;

revoke all on function private.set_notify_config(text, text), private.kick_dispatch(),
  private.notifications_kick(), private.flush_notifications() from public, anon, authenticated;

create trigger notifications_kick after insert on public.notifications
  for each statement execute function private.notifications_kick();

-- ---------------------------------------------------------------------------
-- 10. Demo reset and go-live clean-up
-- ---------------------------------------------------------------------------
create or replace function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  c_priya uuid := '55555555-5555-4555-8555-555555555555';
  c_owner uuid := '66666666-6666-4666-8666-666666666666';
  c_new uuid := '77777777-7777-4777-8777-777777777777';
  demo_ids uuid[];
begin
  demo_ids := array[c_alex, c_crew, c_maria, c_dev, c_priya, c_owner, c_new];
  -- A database finalised with go_live() is never a demo, whoever is asking.
  if (select live from app_settings where id = 1) is distinct from false then
    raise exception 'Demo account required';
  end if;
  if auth.uid() is null or not (auth.uid() = any (demo_ids)) then
    raise exception 'Demo account required';
  end if;
  perform pg_advisory_xact_lock(784121); -- the lock reset_demo_seed() takes
  delete from crew_invites where invited_by = c_owner;
  update profiles set role = 'customer', crew_active = true
  where id in (c_alex, c_maria, c_dev, c_priya, c_new) and (role <> 'customer' or not crew_active);
  update profiles set role = 'crew', crew_active = true where id = c_crew;
  perform public.reset_demo_seed();

  -- Phase 2 state. Seeding the open jobs has just notified every cleaner and the owner; a
  -- fresh demo starts with an empty bell. The only owner of a demo database is the demo owner,
  -- so every owner note is a demo note.
  delete from notifications
  where user_id = any (demo_ids)
     or job_id in (select id from jobs where customer_id = any (demo_ids));
  delete from job_owner_notes where true;
  update profiles set visit_weekday = null, visit_window = null, recurring_paused = false,
                      notify_email = true, notify_push = true
  where id = any (demo_ids);
  update profiles set visit_weekday = 2, visit_window = 'morning' where id = c_alex;
end $$;

-- Unchanged from 20261129000016 except for the three deletes before the switch.
create or replace function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
  seed_hub constant uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  v_email text := lower(trim(coalesce(p_owner_email, '')));
  v_owner uuid; v_confirmed timestamptz; n int;
begin
  perform pg_advisory_xact_lock(784121);
  if v_email = '' or v_email like '%@clearsweep.demo' then
    raise exception 'Give the email address of the real owner account';
  end if;
  select count(*) into n from auth.users where lower(email) = v_email;
  if n = 0 then raise exception 'No account found for %. Sign up in the app first.', v_email; end if;
  if n > 1 then raise exception 'More than one account uses %', v_email; end if;
  select id, email_confirmed_at into v_owner, v_confirmed from auth.users where lower(email) = v_email;
  if v_confirmed is null then
    raise exception 'The account for % has not confirmed its email address yet', v_email;
  end if;

  if (select live from app_settings where id = 1) then
    if exists (select 1 from profiles where id = v_owner and role = 'owner') then return; end if;
    raise exception 'This database is already live with a different owner';
  end if;

  delete from jobs where customer_id = any (demo_ids);
  update jobs set crew_id = null, status = 'open', accepted_at = null
   where crew_id is not null and status not in ('completed', 'cancelled');
  delete from crew_invites where true;
  delete from auth.users where id = any (demo_ids) and email like '%@clearsweep.demo';
  update profiles set role = 'customer', crew_active = true, online = false
   where role <> 'customer' and id <> v_owner;

  delete from hubs where id <> seed_hub;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (seed_hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true)
  on conflict (id) do update set name = excluded.name, operator = excluded.operator, address = excluded.address,
    lat = excluded.lat, lng = excluded.lng, free_radius_miles = excluded.free_radius_miles, active = true;
  update rate_card set (deep_base, base_sqft, base_bedrooms, base_bathrooms, per_100_sqft, extra_bedroom, extra_bathroom, flooring_pct, condition_mult, move_out_mult, maintenance_ratio, sqft_per_labor_hour, travel_free_miles, travel_per_mile, travel_cleaner_share, deposit_pct, cancel_free_hours, rush_hours, rush_pct, cleaner_pay_pct, auto_approve_hours, max_service_miles) = (default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default),
    updated_at = now(), updated_by = null
   where id = 1;

  -- Nothing written while the public demo accounts existed reaches a real person's bell or
  -- device, and the demo owner's private notes do not outlive the demo owner.
  delete from notifications where true;
  delete from push_subscriptions where true;
  delete from job_owner_notes where true;

  update app_settings set live = true where id = 1;
  update profiles set role = 'owner', crew_active = true where id = v_owner;
  if not found then raise exception 'The account for % has no profile', v_email; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 11. Schedules (pg_cron, enabled in 20261127000008)
-- ---------------------------------------------------------------------------
-- cron.schedule() replaces a job of the same name on current pg_cron; older versions add a
-- second one, so drop any existing job first where the catalog is available.
do $$
declare v_name text;
begin
  if to_regclass('cron.job') is not null and to_regprocedure('cron.unschedule(bigint)') is not null then
    foreach v_name in array array['clearsweep-recurring', 'clearsweep-notify-due', 'clearsweep-notify-flush'] loop
      execute 'select cron.unschedule(jobid) from cron.job where jobname = $1' using v_name;
    end loop;
  end if;
end $$;
select cron.schedule('clearsweep-recurring', '0 9 * * *', 'select public.generate_recurring_visits()');
select cron.schedule('clearsweep-notify-due', '*/10 * * * *', 'select public.notify_due()');
select cron.schedule('clearsweep-notify-flush', '*/5 * * * *', 'select private.flush_notifications()');

-- ---------------------------------------------------------------------------
-- 12. Function privileges
-- ---------------------------------------------------------------------------
-- Everything above was created closed (default privileges + clearsweep_lock_new_function).
-- These are the functions the app calls; nothing is granted to anon.
grant execute on function public.assign_job(uuid, uuid) to authenticated;
grant execute on function public.release_job(uuid) to authenticated;
grant execute on function public.list_assignable_crew() to authenticated;
grant execute on function public.reschedule_job(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function public.owner_cancel_job(uuid, boolean, text) to authenticated;
grant execute on function public.report_no_show(uuid, text) to authenticated;
grant execute on function public.set_owner_note(uuid, text) to authenticated;
grant execute on function public.set_visit_preference(smallint, text, boolean) to authenticated;
grant execute on function public.generate_recurring_now() to authenticated;
grant execute on function public.mark_notifications_read(uuid[]) to authenticated;
grant execute on function public.save_push_subscription(text, text, text) to authenticated;
grant execute on function public.delete_push_subscription(text) to authenticated;
-- No API role: notify, notify_when, notify_job_label, notify_due, next_visit_date,
-- generate_recurring_visits, owner_close_job, the trigger functions and everything in `private`.

-- ===== 20261130000018_pilot_operations_fixes.sql =====
-- ClearSweep v0.5.1 — fixes from the independent review of pilot operations (20261130000017).
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-phase2.md.
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 8 grants the app's RPCs.

-- ---------------------------------------------------------------------------
-- 1. A cancelled job can never be brought back by a stale scope request
-- ---------------------------------------------------------------------------
-- The cleaner is not told "the customer declined" when the request closed because the whole
-- clean was cancelled (they get job_cancelled instead).
create or replace function public.scope_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if tg_op = 'INSERT' then
      if new.status = 'pending' then
        perform public.notify(j.customer_id, 'scope_requested', 'Your cleaner asked for a change',
          'Your cleaner proposed a change to the price and time of your clean. Review it in the app.', j.id);
      end if;
    elsif old.status = 'pending' and new.status in ('approved', 'rejected') and j.status <> 'cancelled' then
      perform public.notify(j.crew_id, 'scope_answered',
        case when new.status = 'approved' then 'Scope change approved' else 'Scope change declined' end,
        case when new.status = 'approved' then 'The customer approved your proposed change. You can carry on.'
             else 'The customer declined your proposed change. The original scope stands.' end,
        j.id, '{inapp,push}');
    end if;
  exception when others then
    raise warning 'clearsweep: scope notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- Whatever cancels a job (customer, owner, no-show, a future path, the SQL editor) also closes
-- its open scope requests. Deliberately not wrapped in an exception handler: if the requests
-- cannot be closed, the cancellation must not go through either.
create function public.jobs_close_scope_requests() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update scope_adjustments set status = 'rejected', responded_at = now()
  where job_id = new.id and status = 'pending';
  return null;
end $$;

create trigger jobs_close_scope_requests after update on public.jobs
  for each row
  when (new.status = 'cancelled' and old.status is distinct from new.status)
  execute function public.jobs_close_scope_requests();

-- Requests left open on jobs that were cancelled before this migration.
update public.scope_adjustments set status = 'rejected', responded_at = now()
where status = 'pending' and job_id in (select id from public.jobs where status = 'cancelled');

-- Locks the job first, then the request: the same order as every function that cancels a job,
-- so an answer and a cancellation arriving together cannot deadlock or both win.
create or replace function public.respond_scope_adjustment(p_adjustment_id uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_job_id uuid; v_adj scope_adjustments%rowtype; v_job jobs%rowtype; rc rate_card%rowtype; v_sub numeric;
begin
  select job_id into v_job_id from scope_adjustments where id = p_adjustment_id;
  if v_job_id is null then raise exception 'Adjustment not found'; end if;
  select * into v_job from jobs where id = v_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  select * into v_adj from scope_adjustments where id = p_adjustment_id for update;
  if v_adj.id is null or v_adj.status <> 'pending' or v_job.status <> 'scope_adjustment_pending' then
    raise exception 'This request is no longer open';
  end if;
  update scope_adjustments set status = case when p_approve then 'approved' else 'rejected' end, responded_at = now()
  where id = v_adj.id;
  if p_approve then
    select * into rc from rate_card where id = 1;
    v_sub := greatest(0, v_job.clean_subtotal + (v_adj.proposed_price - v_job.estimated_price));
    update jobs set estimated_price = v_adj.proposed_price, estimated_duration_mins = v_adj.proposed_duration_mins,
      clean_subtotal = v_sub,
      crew_payout = round((v_sub + v_job.rush_fee) * rc.cleaner_pay_pct, 2) + v_job.travel_fee_cleaner,
      status = v_adj.prev_status
    where id = v_job.id;
  else
    update jobs set status = v_adj.prev_status where id = v_job.id;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Notifications: one per person, job and kind in ten minutes
-- ---------------------------------------------------------------------------
-- Still the only writer and still never raises. Twenty reschedules or five release / claim
-- cycles in a row write one row per recipient and kind; the row that is already there takes
-- the latest wording so the bell never shows an out-of-date time. Not limited: the reminders
-- (once only, notifications_once_idx), the money and review events nobody may miss, and chat,
-- which has its own unread-aware limit in messages_notify().
create or replace function public.notify(
  p_user uuid, p_kind text, p_title text, p_body text, p_job uuid,
  p_channels text[] default '{inapp,push,email}'
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_title text := left(coalesce(nullif(btrim(p_title), ''), 'ClearSweep'), 80);
  v_body text := left(coalesce(p_body, ''), 240);
  v_recent uuid;
begin
  if p_user is null or p_kind is null then return; end if;
  if p_job is not null
     and p_kind not in ('review_reminder', 'visit_reminder', 'job_completed', 'job_paid_out', 'job_cancelled',
                        'review_ready', 'touch_up_requested', 'new_message') then
    select id into v_recent from notifications
    where user_id = p_user and job_id = p_job and kind = p_kind and created_at > now() - interval '10 minutes'
    order by created_at desc, id limit 1;
    if v_recent is not null then
      -- Not sent again (delivered_at stays), but back at the top of the bell and unread.
      update notifications set title = v_title, body = v_body, created_at = now(), read_at = null
      where id = v_recent and (title, body) is distinct from (v_title, v_body);
      return;
    end if;
  end if;
  insert into notifications (user_id, job_id, kind, title, body, channels)
  select p_user, p_job, p_kind, v_title, v_body, coalesce(p_channels, '{inapp,push,email}')
  where exists (select 1 from profiles where id = p_user)
    and (p_job is null or exists (select 1 from jobs where id = p_job))
  on conflict do nothing;
exception when others then
  raise warning 'clearsweep: notification % not written (%)', p_kind, sqlerrm;
end $$;

-- Changes from 20261130000017: a clean that goes back to open (owner unassign, crew no-show,
-- hand-back, deactivated cleaner) is offered to the active crew again and the customer is told
-- a new cleaner is being found; a cancellation only names the customer when the customer did it.
create or replace function public.jobs_notify_update() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_actor uuid; v_actor_owner boolean := false;
  v_label text; v_when text; v_customer text; v_crew text; v_prev_crew text; r record;
begin
  begin
    v_actor := auth.uid();
    if v_actor is not null then
      v_actor_owner := exists (select 1 from profiles where id = v_actor and role = 'owner');
    end if;
    v_label := public.notify_job_label(new.booking_type, new.service_tier);
    v_when := public.notify_when(new.scheduled_window);
    select coalesce(nullif(full_name, ''), 'The customer') into v_customer from profiles where id = new.customer_id;
    select coalesce(nullif(full_name, ''), 'Your cleaner') into v_crew from profiles where id = new.crew_id;
    v_customer := coalesce(v_customer, 'The customer');
    v_crew := coalesce(v_crew, 'Your cleaner');

    -- Cancelled: by the customer (cancel_job), by the owner (owner_cancel_job, no-show), or by
    -- nobody signed in (cron, SQL editor).
    if new.status = 'cancelled' and old.status <> 'cancelled' then
      perform public.notify(new.crew_id, 'job_cancelled', 'A clean was cancelled',
        format('The %s on %s was cancelled.', v_label, v_when), new.id);
      if not v_actor_owner then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_cancelled', 'A clean was cancelled',
            case when v_actor is not null and v_actor = new.customer_id
                 then format('%s cancelled the %s on %s.', v_customer, v_label, v_when)
                 else 'This clean was cancelled.' end, new.id);
        end loop;
      end if;
      if v_actor is distinct from new.customer_id then
        perform public.notify(new.customer_id, 'job_cancelled', 'Your clean was cancelled',
          format('Your %s on %s was cancelled.%s', v_label, v_when,
                 case when exists (select 1 from payments where job_id = new.id and kind = 'refund')
                      then ' Your deposit will be refunded.' else ' Message us if you have any questions.' end), new.id);
      end if;
      return null;
    end if;

    if new.status = 'completed' and old.status <> 'completed' then
      perform public.notify(new.customer_id, 'job_completed', 'Your clean is complete',
        format('Your %s is approved and complete. Thank you!', v_label), new.id);
      perform public.notify(new.crew_id, 'job_paid_out', 'Clean approved',
        format('The %s on %s was approved. Your payout is $%s.', v_label, v_when,
               to_char(new.crew_payout, 'FM999,990.00')), new.id, '{inapp,push}');
      return null;
    end if;

    -- Claimed, assigned, reassigned, unassigned or handed back.
    if old.crew_id is distinct from new.crew_id then
      if old.crew_id is not null then
        if new.crew_id is null and v_actor = old.crew_id then
          select coalesce(nullif(full_name, ''), 'A cleaner') into v_prev_crew from profiles where id = old.crew_id;
          for r in select id from profiles where role = 'owner' order by id loop
            perform public.notify(r.id, 'job_released', 'A cleaner handed back a clean',
              format('%s handed back the %s on %s. It is open again.', coalesce(v_prev_crew, 'A cleaner'), v_label, v_when), new.id);
          end loop;
        else
          perform public.notify(old.crew_id, 'job_unassigned', 'A clean was taken off your schedule',
            format('The %s on %s is no longer assigned to you.', v_label, v_when), new.id);
        end if;
      end if;
      if new.crew_id is not null then
        if old.crew_id is null then
          perform public.notify(new.customer_id, 'crew_assigned', 'Your cleaner is confirmed',
            format('%s will take care of your %s on %s.', v_crew, v_label, v_when), new.id);
        else
          perform public.notify(new.customer_id, 'crew_changed', 'Your cleaner changed',
            format('%s will now take care of your %s on %s.', v_crew, v_label, v_when), new.id);
        end if;
        -- A claim (accept_job) is the cleaner's own action; an assignment is somebody else's.
        if v_actor is distinct from new.crew_id then
          perform public.notify(new.crew_id, 'job_assigned', 'You have a new clean',
            format('You were assigned a %s on %s.', v_label, v_when), new.id);
        end if;
      elsif new.status = 'open' then
        -- Open again: the customer hears a new cleaner is coming, and the rest of the active
        -- crew can claim it (the cleaner who just lost or handed back the job is not asked).
        perform public.notify(new.customer_id, 'crew_changed', 'Your cleaner changed',
          'We''re assigning a new cleaner to your clean.', new.id);
        for r in select id from profiles
                 where role = 'crew' and crew_active and id is distinct from old.crew_id order by id loop
          perform public.notify(r.id, 'job_available', 'New clean available',
            format('A %s on %s is open. Claim it in the app.', v_label, v_when), new.id, '{inapp,push}');
        end loop;
      end if;
    end if;

    if old.status is distinct from new.status then
      if old.status = 'accepted' and new.status = 'in_progress' then
        perform public.notify(new.customer_id, 'job_started', 'Your clean has started',
          format('%s has started your %s.', v_crew, v_label), new.id, '{inapp,push}');
      elsif new.status = 'pending_review' then
        perform public.notify(new.customer_id, 'review_ready', 'Your clean is ready to review',
          format('Look over the photos, then approve or ask for a touch-up.%s',
                 case when new.auto_approve_at is not null
                      then format(' It is approved automatically on %s.', public.notify_when(new.auto_approve_at))
                      else '' end), new.id);
      elsif new.status = 'touch_up' then
        perform public.notify(new.crew_id, 'touch_up_requested', 'Touch-up requested',
          format('The customer flagged rooms on the %s. Check their notes and retake the After photos.', v_label), new.id);
      end if;
    end if;

    if (old.scheduled_window is distinct from new.scheduled_window or old.scheduled_end is distinct from new.scheduled_end)
       and new.status not in ('cancelled', 'completed') then
      if v_actor is distinct from new.customer_id then
        perform public.notify(new.customer_id, 'job_rescheduled', 'Your clean was rescheduled',
          format('Your %s is now on %s.', v_label, v_when), new.id);
      end if;
      if v_actor is distinct from new.crew_id then
        perform public.notify(new.crew_id, 'job_rescheduled', 'A clean was rescheduled',
          format('The %s for %s moved to %s.', v_label, v_customer, v_when), new.id);
      end if;
      if v_actor = new.customer_id then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_rescheduled', 'A clean was rescheduled',
            format('%s moved the %s to %s.', v_customer, v_label, v_when), new.id);
        end loop;
      end if;
    end if;
  exception when others then
    raise warning 'clearsweep: job notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Chat: the owner takes part, and a message on an unassigned clean reaches somebody
-- ---------------------------------------------------------------------------
drop policy messages_read on public.messages;
create policy messages_read on public.messages for select to authenticated
  using (public.is_job_participant(job_id) or (select public.is_owner()));
drop policy messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated
  with check (sender_id = (select auth.uid())
              and (public.is_job_participant(job_id) or (select public.is_owner())));
-- The column grant is unchanged: insert (job_id, sender_id, content).

-- Customer → the assigned cleaner and every owner (by email too while nobody is assigned);
-- cleaner → the customer; owner → the customer and the assigned cleaner, as "BrightClean".
-- Each recipient hears at most once per 10 minutes while they have not read the last one.
-- The message text is never copied into the notification (it may hold a door code).
create or replace function public.messages_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; v_from text; v_when text; v_owner_channels text[]; r record;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if j.id is null then return null; end if;
    v_when := public.notify_when(j.scheduled_window);
    v_owner_channels := case when j.crew_id is null then '{inapp,push,email}'::text[] else '{inapp,push}'::text[] end;
    if new.sender_id = j.customer_id or new.sender_id = j.crew_id then
      select coalesce(nullif(full_name, ''), 'Someone') into v_from from profiles where id = new.sender_id;
      v_from := coalesce(v_from, 'Someone');
    elsif exists (select 1 from profiles where id = new.sender_id and role = 'owner') then
      v_from := 'BrightClean';
    else
      return null;
    end if;
    for r in
      select j.crew_id as id, '{inapp,push}'::text[] as channels, false as is_owner
        where new.sender_id = j.customer_id and j.crew_id is not null
      union all
      select p.id, v_owner_channels, true from profiles p
        where new.sender_id = j.customer_id and p.role = 'owner'
      union all
      select j.customer_id, '{inapp,push}'::text[], false
        where new.sender_id is distinct from j.customer_id
      union all
      select j.crew_id, '{inapp,push}'::text[], false
        where new.sender_id is distinct from j.customer_id and new.sender_id is distinct from j.crew_id
          and j.crew_id is not null
    loop
      continue when r.id is null or r.id = new.sender_id;
      continue when exists (select 1 from notifications n
                            where n.user_id = r.id and n.job_id = j.id and n.kind = 'new_message'
                              and n.read_at is null and n.created_at > now() - interval '10 minutes');
      perform public.notify(r.id, 'new_message', 'New message',
        case when r.is_owner
             then format('%s sent a message about the clean on %s.%s', v_from, v_when,
                         case when j.crew_id is null then ' No cleaner is assigned yet.' else '' end)
             else format('%s sent you a message about the clean on %s.', v_from, v_when) end,
        j.id, r.channels);
    end loop;
  exception when others then
    raise warning 'clearsweep: message notification skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Arrival windows: finite, within 120 days, 1 to 8 hours long
-- ---------------------------------------------------------------------------
create function public.arrival_window_ok(p_window timestamptz, p_end timestamptz) returns boolean
language sql stable set search_path = public as $$
  select coalesce(isfinite(p_window) and isfinite(p_end)
                  and p_window > now() and p_window <= now() + interval '120 days'
                  and p_end - p_window between interval '1 hour' and interval '8 hours', false);
$$;

-- Unchanged from 20261130000017 except for the window check.
create or replace function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or not (v_owner or v_job.customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be rescheduled'; end if;
  if not public.arrival_window_ok(p_window, p_end) then
    raise exception 'Choose a new arrival window';
  end if;
  if not v_owner then
    select rush_hours into v_rush from rate_card where id = 1;
    if v_job.scheduled_window < now() + make_interval(secs => 3600 * coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48))
       or p_window < now() + make_interval(hours => coalesce(v_rush, 24)) then
      raise exception 'Too close to the start to change online — message us instead';
    end if;
  end if;
  update jobs set scheduled_window = p_window, scheduled_end = p_end
  where id = v_job.id and (scheduled_window is distinct from p_window or scheduled_end is distinct from p_end);
  -- A reminder already sent for the old time must not stop the one for the new time.
  if p_window > now() + interval '24 hours' then
    delete from notifications where job_id = v_job.id and kind = 'visit_reminder';
  end if;
end $$;

-- confirm_clean() is wrapped, not rewritten: the implementation from 20261128000014 keeps its
-- body under a new name that no API role may call, and the endpoint checks the window first.
-- The check is skipped where the implementation answers before looking at the window (a caller
-- who is not a customer, a missing checkout reference, a retried checkout), so those answers
-- are exactly what they were.
alter function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  rename to confirm_clean_base;
revoke execute on function public.confirm_clean_base(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  from public, anon, authenticated;

create function public.confirm_clean(
  p_request_id uuid, p_expected_total numeric, p_expected_deposit numeric, p_expected_cancel_hours numeric,
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
begin
  if p_request_id is not null
     and exists (select 1 from profiles where id = auth.uid() and role = 'customer')
     and not exists (select 1 from jobs where customer_id = auth.uid() and booking_request_id = p_request_id)
     and not public.arrival_window_ok(p_scheduled_window, p_scheduled_end) then
    raise exception 'Choose a new arrival window';
  end if;
  return public.confirm_clean_base(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

-- ---------------------------------------------------------------------------
-- 5. Push subscriptions: only real push services, and no taking over a device
-- ---------------------------------------------------------------------------
-- The same rule as src/lib/notify/endpoints.ts. https only; no user info, no port other than
-- 443, no IP literal (a host must be one of the names below, so no address can match).
create function public.push_endpoint_allowed(p_endpoint text) returns boolean
language plpgsql immutable set search_path = public as $$
declare v_authority text; v_host text;
begin
  if p_endpoint is null or char_length(p_endpoint) > 1000 or left(p_endpoint, 8) <> 'https://'
     or p_endpoint ~ '[[:space:][:cntrl:]\\]' then
    return false;
  end if;
  v_authority := substring(p_endpoint from '^https://([^/?#]*)');
  if v_authority is null or position('@' in v_authority) > 0 then return false; end if;
  v_host := lower(regexp_replace(v_authority, ':443$', ''));
  if v_host !~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' then return false; end if;
  return v_host in ('fcm.googleapis.com', 'updates.push.services.mozilla.com')
      or v_host like '%.push.apple.com'
      or v_host like '%.notify.windows.com';
end $$;

-- Endpoints saved before the allowlist existed.
delete from public.push_subscriptions where not public.push_endpoint_allowed(endpoint);

-- A browser that signs in as somebody else still moves its subscription to them, but only by
-- presenting the keys already stored for that endpoint: knowing somebody's endpoint URL is not
-- enough to redirect or re-key their notifications. Ten devices per person.
create or replace function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); v_sub push_subscriptions%rowtype;
begin
  if me is null or not exists (select 1 from profiles where id = me) then raise exception 'Sign in first'; end if;
  if not public.push_endpoint_allowed(p_endpoint)
     or coalesce(char_length(p_p256dh), 0) not between 1 and 300
     or coalesce(char_length(p_auth), 0) not between 1 and 300 then
    raise exception 'Invalid push subscription';
  end if;
  perform 1 from profiles where id = me for update; -- one save at a time per person
  select * into v_sub from push_subscriptions where endpoint = p_endpoint for update;
  if v_sub.id is not null then
    if v_sub.user_id <> me and (v_sub.p256dh <> p_p256dh or v_sub.auth <> p_auth) then
      raise exception 'Invalid push subscription';
    end if;
    update push_subscriptions set user_id = me, p256dh = p_p256dh, auth = p_auth, created_at = now()
    where id = v_sub.id;
  else
    insert into push_subscriptions (user_id, endpoint, p256dh, auth)
    values (me, p_endpoint, p_p256dh, p_auth)
    on conflict (endpoint) do nothing;
    if not found then raise exception 'Invalid push subscription'; end if; -- lost a race for the endpoint
  end if;
  delete from push_subscriptions
  where user_id = me
    and id in (select id from push_subscriptions where user_id = me
               order by created_at desc, id offset 10);
end $$;

-- ---------------------------------------------------------------------------
-- 6. go_live keeps the new owner's own devices
-- ---------------------------------------------------------------------------
-- Unchanged from 20261130000017 except for the push_subscriptions delete.
create or replace function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
  seed_hub constant uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  v_email text := lower(trim(coalesce(p_owner_email, '')));
  v_owner uuid; v_confirmed timestamptz; n int;
begin
  perform pg_advisory_xact_lock(784121);
  if v_email = '' or v_email like '%@clearsweep.demo' then
    raise exception 'Give the email address of the real owner account';
  end if;
  select count(*) into n from auth.users where lower(email) = v_email;
  if n = 0 then raise exception 'No account found for %. Sign up in the app first.', v_email; end if;
  if n > 1 then raise exception 'More than one account uses %', v_email; end if;
  select id, email_confirmed_at into v_owner, v_confirmed from auth.users where lower(email) = v_email;
  if v_confirmed is null then
    raise exception 'The account for % has not confirmed its email address yet', v_email;
  end if;

  if (select live from app_settings where id = 1) then
    if exists (select 1 from profiles where id = v_owner and role = 'owner') then return; end if;
    raise exception 'This database is already live with a different owner';
  end if;

  delete from jobs where customer_id = any (demo_ids);
  update jobs set crew_id = null, status = 'open', accepted_at = null
   where crew_id is not null and status not in ('completed', 'cancelled');
  delete from crew_invites where true;
  delete from auth.users where id = any (demo_ids) and email like '%@clearsweep.demo';
  update profiles set role = 'customer', crew_active = true, online = false
   where role <> 'customer' and id <> v_owner;

  delete from hubs where id <> seed_hub;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (seed_hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true)
  on conflict (id) do update set name = excluded.name, operator = excluded.operator, address = excluded.address,
    lat = excluded.lat, lng = excluded.lng, free_radius_miles = excluded.free_radius_miles, active = true;
  update rate_card set (deep_base, base_sqft, base_bedrooms, base_bathrooms, per_100_sqft, extra_bedroom, extra_bathroom, flooring_pct, condition_mult, move_out_mult, maintenance_ratio, sqft_per_labor_hour, travel_free_miles, travel_per_mile, travel_cleaner_share, deposit_pct, cancel_free_hours, rush_hours, rush_pct, cleaner_pay_pct, auto_approve_hours, max_service_miles) = (default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default),
    updated_at = now(), updated_by = null
   where id = 1;

  -- Nothing written while the public demo accounts existed reaches a real person's bell or
  -- device, and the demo owner's private notes do not outlive the demo owner. The new owner's
  -- own devices stay: they turned notifications on before the switch and should not have to
  -- do it again.
  delete from notifications where true;
  delete from push_subscriptions where user_id is distinct from v_owner;
  delete from job_owner_notes where true;

  update app_settings set live = true where id = 1;
  update profiles set role = 'owner', crew_active = true where id = v_owner;
  if not found then raise exception 'The account for % has no profile', v_email; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Recurring visits are booked mid-morning in Detroit, not at 4 AM
-- ---------------------------------------------------------------------------
-- 15:00 UTC is 10 AM (EST) or 11 AM (EDT) in America/Detroit.
do $$
begin
  if to_regclass('cron.job') is not null and to_regprocedure('cron.unschedule(bigint)') is not null then
    execute 'select cron.unschedule(jobid) from cron.job where jobname = $1' using 'clearsweep-recurring';
  end if;
end $$;
select cron.schedule('clearsweep-recurring', '0 15 * * *', 'select public.generate_recurring_visits()');

-- ---------------------------------------------------------------------------
-- 8. Function privileges
-- ---------------------------------------------------------------------------
-- The new confirm_clean() is the only function here the app calls that did not already hold a
-- grant (create or replace keeps the grants of respond_scope_adjustment, reschedule_job and
-- save_push_subscription).
grant execute on function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) to authenticated;
-- No API role: arrival_window_ok, push_endpoint_allowed, jobs_close_scope_requests,
-- confirm_clean_base.

-- ===== 20261201000019_pilot_payments.sql =====
-- ClearSweep v0.6.0 — real money: Stripe checkout sessions, payment tasks, refunds.
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-phase3.md and
-- docs/superpowers/specs/phase3-db-interface.md (the functions the server routes call).
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 13 grants them.
--
-- Rules this migration keeps:
--   * a database in `simulated` mode behaves exactly as before for every existing RPC;
--   * no Stripe secret, client secret or card number is ever stored here;
--   * a job is created in stripe mode only by pay_finalize_checkout(), after the server has
--     verified the payment with Stripe, and only when the amount paid equals the deposit;
--   * every charge and refund is a row in payment_tasks, at most one live row per job and kind;
--   * lock order everywhere: checkout session -> profile -> job -> payment task -> payment.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column payments_mode text not null default 'simulated'
    constraint app_settings_payments_mode_check check (payments_mode in ('simulated', 'stripe')),
  -- Real cards only in a database finalised with go_live().
  add constraint app_settings_stripe_needs_live check (payments_mode = 'simulated' or live);

-- Card on file (display only: brand and last four digits). Not client-writable: profile
-- updates are column-granted. The Stripe customer id is kept out of this table because the
-- app reads profiles with select *; it lives in private.stripe_customers.
alter table public.profiles
  add column card_brand text constraint profiles_card_brand_len check (char_length(card_brand) <= 20),
  add column card_last4 text constraint profiles_card_last4_check check (card_last4 ~ '^[0-9]{4}$'),
  add column card_consent_at timestamptz;
comment on column public.profiles.card_consent_at is 'When the customer authorised later charges (balance, plan-visit deposits)';

alter table public.payments
  add column status text not null default 'succeeded'
    constraint payments_status_check check (status in ('pending', 'succeeded', 'failed', 'refunded', 'cancelled')),
  add column stripe_payment_intent_id text constraint payments_stripe_payment_intent_key unique,
  add column stripe_refund_id text constraint payments_stripe_refund_key unique,
  add column failure_message text,
  add column attempts integer not null default 0,
  add column updated_at timestamptz not null default now();
comment on column public.payments.status is 'Only succeeded rows are money that moved; sums shown to users count only those';

-- The money path of a job is fixed when it is booked.
alter table public.jobs
  add column payments_mode text not null default 'simulated'
    constraint jobs_payments_mode_check check (payments_mode in ('simulated', 'stripe')),
  add column balance_status text
    constraint jobs_balance_status_check check (balance_status in ('due', 'paid', 'failed', 'checking')),
  add column deposit_status text
    constraint jobs_deposit_status_check check (deposit_status in ('due', 'paid', 'failed', 'checking'));
comment on column public.jobs.balance_status is 'due | paid | failed | checking (the last charge has an unknown outcome and a person is checking Stripe; nothing for the customer to do)';

-- ---------------------------------------------------------------------------
-- 2. Tables (no client access at all)
-- ---------------------------------------------------------------------------
create table public.checkout_sessions (
  id uuid primary key, -- the wizard's booking request id
  customer_id uuid not null references public.profiles (id) on delete cascade,
  payload jsonb not null, -- the confirm_clean arguments
  quote jsonb,
  total numeric(10, 2),
  deposit numeric(10, 2),
  stripe_payment_intent_id text unique, -- PaymentIntent, or SetupIntent when the deposit is 0
  superseded_intents text[] not null default '{}',
  status text not null default 'open' check (status in ('open', 'paid', 'booked', 'expired', 'failed')),
  fail_status text check (fail_status in ('quote_changed', 'amount_mismatch')),
  fail_reason text,
  refund_task_id uuid,
  consent_at timestamptz,
  -- Set by pay_mark_checkout_paid(): Stripe has the money, the booking is not made yet.
  paid_at timestamptz,
  paid_amount_cents integer,
  paid_brand text,
  paid_last4 text,
  alerted_at timestamptz,
  job_id uuid references public.jobs (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '2 hours'
);
create index checkout_sessions_customer_idx on public.checkout_sessions (customer_id);
create index checkout_sessions_job_idx on public.checkout_sessions (job_id);
create index checkout_sessions_open_idx on public.checkout_sessions (expires_at) where status = 'open';

create table public.payment_tasks (
  id uuid primary key default gen_random_uuid(),
  -- set null, not cascade: money still owed either way must outlive the job and the account.
  -- private.release_job_money() detaches or removes every task before a job row goes, so
  -- these foreign-key actions never have anything left to do.
  job_id uuid references public.jobs (id) on delete set null,
  checkout_session_id uuid references public.checkout_sessions (id) on delete set null,
  customer_id uuid references public.profiles (id) on delete set null,
  kind text not null check (kind in ('balance', 'refund', 'deposit_visit')),
  amount numeric(10, 2) not null check (amount > 0),
  status text not null default 'queued' check (status in ('queued', 'processing', 'done', 'failed', 'cancelled')),
  attempts integer not null default 0,      -- concluded attempts; the next one is attempts + 1
  schedule_step integer not null default 0, -- declines since the last (re)start of the retry schedule
  tries integer not null default 0,         -- times claimed, including re-claims of a stuck attempt
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  attempt_started_at timestamptz,           -- first claim of the current attempt
  outcome_unknown boolean not null default false, -- parked: Stripe must be checked by a person
  last_error text,
  payment_id uuid references public.payments (id) on delete set null,
  stripe_intent_id text, -- refund: the PaymentIntent to refund
  customer_retries timestamptz[] not null default '{}', -- when the customer asked for a retry
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint payment_tasks_refund_target check (kind <> 'refund' or stripe_intent_id is not null)
);
-- One live charge / refund per job and kind, whatever races.
create unique index payment_tasks_job_kind_idx on public.payment_tasks (job_id, kind)
  where status in ('queued', 'processing', 'done');
-- A payment that never became a booking is refunded at most once.
create unique index payment_tasks_orphan_refund_idx on public.payment_tasks (stripe_intent_id)
  where kind = 'refund' and job_id is null;
create index payment_tasks_due_idx on public.payment_tasks (next_attempt_at) where status in ('queued', 'processing');
create index payment_tasks_payment_idx on public.payment_tasks (payment_id);
create index payment_tasks_customer_idx on public.payment_tasks (customer_id);
create index payment_tasks_session_idx on public.payment_tasks (checkout_session_id);

create table public.stripe_events (
  id text primary key,
  type text,
  received_at timestamptz not null default now()
);

alter table public.checkout_sessions enable row level security;
alter table public.payment_tasks enable row level security;
alter table public.stripe_events enable row level security;
-- The owner's free-text note on a payment (paid offline). Owner-only: the customer and the
-- cleaner read payments rows, never this.
create table public.payment_owner_notes (
  payment_id uuid primary key references public.payments (id) on delete cascade,
  note text not null check (char_length(note) between 1 and 500),
  created_at timestamptz not null default now()
);
alter table public.payment_owner_notes enable row level security;
revoke all on public.payment_owner_notes from anon, authenticated, public;
grant select on public.payment_owner_notes to authenticated;
create policy payment_owner_notes_owner_read on public.payment_owner_notes for select to authenticated
  using ((select public.is_owner()));

-- A cleaner sees the payment rows of their jobs exactly as before for simulated jobs. Rows of
-- card-paid jobs carry Stripe ids and decline messages: those are for the customer and the
-- owner only.
create function public.crew_can_view_payments(p_job_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from jobs j
                 where j.id = p_job_id and j.crew_id = auth.uid() and j.payments_mode = 'simulated');
$$;
drop policy payments_read on public.payments;
create policy payments_read on public.payments for select to authenticated
  using (customer_id = (select auth.uid()) or (select public.is_owner()) or public.crew_can_view_payments(job_id));

-- RLS on, no policy, no grant: nothing is readable or writable by anon / authenticated.
revoke all on public.checkout_sessions, public.payment_tasks, public.stripe_events from anon, authenticated, public;

create table private.stripe_customers (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  customer_id text not null unique,
  created_at timestamptz not null default now()
);
create table private.payments_config (
  id integer primary key check (id = 1),
  run_url text,
  secret text
);
revoke all on private.stripe_customers, private.payments_config from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Internal helpers (schema private: not exposed, no API role may use it)
-- ---------------------------------------------------------------------------
create function private.payments_mode() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select payments_mode from public.app_settings where id = 1), 'simulated');
$$;

-- The booking functions identify the customer with auth.uid(). A service-role caller has no
-- user, so the checkout functions put the customer into the request claims for the duration of
-- the booking call and restore the caller's claims afterwards. Transaction-local: nothing
-- leaks into another request, and an error undoes it with everything else.
create function private.act_as(p_user uuid) returns text[]
language plpgsql set search_path = '' as $$
declare prev text[] := array[current_setting('request.jwt.claims', true),
                             current_setting('request.jwt.claim.sub', true),
                             current_setting('request.jwt.claim.role', true)];
begin
  if p_user is null then raise exception 'Missing user'; end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  return prev;
end $$;

create function private.act_restore(p_prev text[]) returns void
language plpgsql set search_path = '' as $$
begin
  perform set_config('request.jwt.claims', coalesce(p_prev[1], ''), true);
  perform set_config('request.jwt.claim.sub', coalesce(p_prev[2], ''), true);
  perform set_config('request.jwt.claim.role', coalesce(p_prev[3], ''), true);
end $$;

create function private.cents(p_amount numeric) returns integer
language sql immutable set search_path = '' as $$ select round(p_amount * 100)::integer; $$;

create function private.money(p_amount numeric) returns text
language sql immutable set search_path = '' as $$ select '$' || to_char(abs(p_amount), 'FM999,990.00'); $$;

create function private.clean_brand(p_brand text) returns text
language sql immutable set search_path = '' as $$
  select nullif(left(btrim(regexp_replace(lower(coalesce(p_brand, '')), '[^a-z0-9_ ]', '', 'g')), 20), '');
$$;

create function private.card_label(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select initcap(replace(coalesce(card_brand, 'card'), '_', ' ')) || ' •••• ' || card_last4
                   from public.profiles where id = p_user and card_last4 is not null), 'Card on file');
$$;

-- Inserts a task unless a live one already exists for the job and kind (or, for a refund with
-- no job, for the intent). Returns the new id, or NULL when one was already there.
create function private.queue_task(
  p_job uuid, p_session uuid, p_customer uuid, p_kind text, p_amount numeric, p_intent text
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.payment_tasks (job_id, checkout_session_id, customer_id, kind, amount, stripe_intent_id)
  values (p_job, p_session, p_customer, p_kind, p_amount, p_intent)
  on conflict do nothing
  returning id into v_id;
  return v_id;
end $$;

-- A job row is about to go (deleted directly, or with its customer's account). Money state
-- must not go with it:
--   * deposit paid on a booking that never started          -> a refund is queued;
--   * a refund not yet sent                                  -> kept, detached from the job;
--   * a charge that is with Stripe right now (processing)    -> kept, detached; if it turns out
--     to have succeeded it is recorded and refunded in full (apply_task_result);
--   * an unpaid balance / deposit of a completed clean       -> kept, detached and failed, on
--     the owner's list (owner_overview().unpaid_detached; write-off only — there is nobody
--     left to charge);
--   * everything else (finished tasks, charges for work that will not happen) -> removed.
-- Detached tasks carry no job, payment, customer or checkout reference, so nothing here
-- depends on the order in which the cascades run.
create function private.release_job_money(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; v_intent text; v_owed numeric; r record;
begin
  select * into j from jobs where id = p_job_id;
  if j.id is null then return; end if;
  if j.payments_mode = 'stripe' and j.status in ('open', 'accepted') and j.deposit_status = 'paid' and j.deposit_amount > 0
     and not exists (select 1 from payment_tasks where job_id = j.id and kind = 'refund') then
    select stripe_payment_intent_id into v_intent from payments
    where job_id = j.id and kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id is not null;
    if v_intent is not null then
      perform private.queue_task(null, null, null, 'refund', j.deposit_amount, v_intent);
    end if;
  end if;
  -- Removed: finished tasks, and charges for work that will not happen — but only those that
  -- are certainly not with Stripe. A processing or outcome-unknown charge may have taken
  -- money: it is always kept (detached below) so a late success can be recorded and refunded.
  delete from payment_tasks
  where job_id = j.id
    and (status in ('done', 'cancelled')
         or (kind in ('balance', 'deposit_visit') and status in ('queued', 'failed') and not outcome_unknown
             and j.status <> 'completed'));
  select coalesce(sum(amount), 0) into v_owed from payment_tasks
  where job_id = j.id and kind in ('balance', 'deposit_visit') and status in ('queued', 'failed') and not outcome_unknown;
  if v_owed > 0 then
    update payment_tasks set status = 'failed', last_error = 'The account was deleted before this was paid', updated_at = now()
    where job_id = j.id and kind in ('balance', 'deposit_visit') and status in ('queued', 'failed') and not outcome_unknown;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'An unpaid amount was left behind',
        format('A clean was removed with %s still unpaid. It is on your unpaid list to write off.', private.money(v_owed)), null);
    end loop;
  end if;
  update payment_tasks set job_id = null, payment_id = null, customer_id = null, checkout_session_id = null, updated_at = now()
  where job_id = j.id;
end $$;

create function public.jobs_release_money() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform private.release_job_money(old.id);
  return old;
end $$;
create trigger jobs_release_money before delete on public.jobs
  for each row execute function public.jobs_release_money();

-- Account deletion: handled before any cascade runs, while every row is still there.
create function public.profiles_release_money() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id from jobs where customer_id = old.id order by id loop
    perform private.release_job_money(r.id);
  end loop;
  -- Paid at Stripe, never booked: the money goes back.
  for r in select * from checkout_sessions
           where customer_id = old.id and status = 'paid' and coalesce(paid_amount_cents, 0) > 0
                 and stripe_payment_intent_id is not null loop
    perform private.queue_task(null, null, null, 'refund', r.paid_amount_cents / 100.0, r.stripe_payment_intent_id);
  end loop;
  update payment_tasks set checkout_session_id = null, updated_at = now()
  where checkout_session_id in (select id from checkout_sessions where customer_id = old.id);
  update payment_tasks set customer_id = null, updated_at = now() where customer_id = old.id;
  return old;
end $$;
create trigger profiles_release_money before delete on public.profiles
  for each row execute function public.profiles_release_money();

-- Stripe will not charge less than 50 cents. Smaller amounts are waived, never queued.
create function private.chargeable_cents(p_amount numeric) returns integer
language sql immutable set search_path = '' as $$
  select case when round(coalesce(p_amount, 0) * 100) < 50 then 0 else round(p_amount * 100)::integer end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Hand-off to /api/payments/run (mirrors the notification hand-off in 20261130000017)
-- ---------------------------------------------------------------------------
-- Run from the SQL editor:  select private.set_payments_config('https://<app>/api/payments/run', '<PAYMENTS_SECRET>');
-- Both NULL switches the hand-off off again.
create function private.set_payments_config(p_url text, p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_url is null and p_secret is null then
    delete from private.payments_config where id = 1;
    return;
  end if;
  if p_url is null or p_url !~ '^https://[^[:space:]]+$' then
    raise exception 'The payments URL must start with https://';
  end if;
  if p_secret is null or char_length(p_secret) < 16 then
    raise exception 'Use a secret of at least 16 characters';
  end if;
  insert into private.payments_config (id, run_url, secret) values (1, p_url, p_secret)
  on conflict (id) do update set run_url = excluded.run_url, secret = excluded.secret;
end $$;

-- Does nothing (and never raises) unless the config row is set and pg_net is installed.
create function private.kick_payments() returns boolean
language plpgsql security definer set search_path = '' as $$
declare cfg private.payments_config%rowtype;
begin
  select * into cfg from private.payments_config where id = 1;
  if cfg.run_url is null or cfg.secret is null or to_regnamespace('net') is null then
    return false;
  end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3)'
    using cfg.run_url,
          jsonb_build_object('Content-Type', 'application/json', 'x-payments-secret', cfg.secret),
          '{}'::jsonb;
  return true;
exception when others then
  raise warning 'clearsweep: payments hand-off failed (%)', sqlerrm;
  return false;
end $$;

-- At most one request per transaction; the route drains everything due.
create function private.kick_payments_once() returns void
language plpgsql security definer set search_path = '' as $$
declare v_xid text := pg_catalog.pg_current_xact_id()::text;
begin
  if current_setting('clearsweep.payments_xid', true) is distinct from v_xid then
    if private.kick_payments() then
      perform set_config('clearsweep.payments_xid', v_xid, true);
    end if;
  end if;
exception when others then
  null;
end $$;

create function private.payment_tasks_kick() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.kick_payments_once();
  return null;
end $$;

create trigger payment_tasks_kick after insert on public.payment_tasks
  for each statement execute function private.payment_tasks_kick();

-- An attempt is only safe to repeat while Stripe still remembers its idempotency key (24 hours).
-- A task still processing 23 hours after its attempt started is taken out of the automatic
-- path for good: failed, flagged outcome_unknown, shown to the owner, never charged again
-- unless the owner has checked Stripe (owner_resolve_unknown_payment). The attempt counts as
-- used, so any later attempt gets a new key. Lock order: job, then task.
create function private.park_unknown_tasks() returns integer
language plpgsql security definer set search_path = public as $$
declare
  c record; t payment_tasks%rowtype; r record; n integer := 0;
  c_error constant text := 'Outcome unknown — check Stripe before retrying';
begin
  for c in select id, job_id from payment_tasks
           where status = 'processing' and coalesce(attempt_started_at, claimed_at) <= now() - interval '23 hours'
           order by id
  loop
    if c.job_id is not null then perform 1 from jobs where id = c.job_id for update; end if;
    select * into t from payment_tasks
    where id = c.id and status = 'processing' and coalesce(attempt_started_at, claimed_at) <= now() - interval '23 hours'
    for update;
    continue when t.id is null;
    update payment_tasks set status = 'failed', outcome_unknown = true, attempts = attempts + 1,
      last_error = c_error, updated_at = now()
    where id = t.id;
    update payments set status = 'failed', failure_message = 'We could not confirm this payment and are checking it.',
      attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id and status <> 'succeeded';
    -- 'checking' tells the customer's screen there is nothing for them to do yet.
    if t.kind = 'balance' then
      update jobs set balance_status = 'checking' where id = t.job_id and status <> 'cancelled';
    elsif t.kind = 'deposit_visit' then
      update jobs set deposit_status = 'checking' where id = t.job_id and status <> 'cancelled';
    end if;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'Check a payment in Stripe',
        format('We never heard back about a %s %s. Look it up in Stripe before retrying or marking it paid.',
               private.money(t.amount), case t.kind when 'refund' then 'refund' when 'balance' then 'balance charge' else 'visit deposit charge' end),
        t.job_id);
    end loop;
    n := n + 1;
  end loop;
  return n;
end $$;

-- Cron: a checkout marked paid more than 15 minutes ago and still not booked is finalized here
-- with what was recorded when it was paid (pay_mark_checkout_paid keeps that amount down to
-- what Stripe still holds): booked if the booking is still valid and the amount is the
-- deposit, otherwise closed with the refund of what is held queued — pay_finalize_checkout
-- decides, as for any other caller. If it cannot be finalized at all it is tried again on
-- every run, and after 24 hours it is no longer booked: it is closed and refunded.
-- The owner is told once when it is first stuck or refunded, and once more if the 24-hour
-- refund happens.
create function private.sweep_paid_checkouts() returns integer
language plpgsql security definer set search_path = public as $$
declare s checkout_sessions%rowtype; res jsonb; v_task uuid; v_body text; r record; n integer := 0;
begin
  for s in select * from checkout_sessions
           where status = 'paid' and paid_at < now() - interval '15 minutes' order by paid_at, id
  loop
    res := null; v_body := null;
    n := n + 1;
    if s.paid_at < now() - interval '24 hours' then
      -- Too old to book on anybody's behalf: the money goes back.
      perform 1 from checkout_sessions where id = s.id and status = 'paid' for update;
      continue when not found;
      v_task := private.refund_unbooked(s.id, s.customer_id, s.stripe_payment_intent_id, s.paid_amount_cents);
      update checkout_sessions set status = 'failed', fail_status = 'quote_changed',
        fail_reason = 'Not booked within 24 hours of payment', refund_task_id = v_task, alerted_at = now(), updated_at = now()
      where id = s.id;
      v_body := format('A customer paid %s a day ago and the clean was never booked. The app is refunding it now. Do not refund it in Stripe yourself.',
                       private.money(s.paid_amount_cents / 100.0));
    else
      begin
        res := public.pay_finalize_checkout(s.id, s.stripe_payment_intent_id, s.paid_amount_cents, s.paid_brand, s.paid_last4);
      exception when others then
        res := null;
      end;
      continue when res ->> 'status' = 'booked' or s.alerted_at is not null;
      update checkout_sessions set alerted_at = now() where id = s.id;
      v_body := case when res is null
        then format('A customer paid %s but the booking has not gone through yet. Do not refund it in Stripe yourself: the app refunds it if it cannot be booked within 24 hours.',
                    private.money(s.paid_amount_cents / 100.0))
        else format('A customer paid %s but the clean could no longer be booked. Do not refund it in Stripe yourself: the app is refunding it.',
                    private.money(s.paid_amount_cents / 100.0)) end;
    end if;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'A paid checkout was not booked', v_body, null);
    end loop;
  end loop;
  return n;
exception when others then
  raise warning 'clearsweep: paid checkout sweep failed (%)', sqlerrm;
  return n;
end $$;

-- Cron, every 5 minutes: close checkout sessions nobody paid, forget old webhook ids, and ask
-- the app to run while something is due (or stuck in processing).
create function private.flush_payments() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.checkout_sessions set status = 'expired', updated_at = now()
  where status = 'open' and expires_at < now();
  delete from public.stripe_events where received_at < now() - interval '90 days';
  perform private.park_unknown_tasks();
  perform private.sweep_paid_checkouts();
  if exists (select 1 from public.payment_tasks
             where (status = 'queued' and next_attempt_at <= now())
                or (status = 'processing' and claimed_at < now() - interval '10 minutes'
                    and (job_id is not null or kind = 'refund'))) then
    return private.kick_payments();
  end if;
  return false;
end $$;

-- SQL editor only. Stripe mode is refused until go_live() has run.
create function private.set_payments_mode(p_mode text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_mode is null or p_mode not in ('simulated', 'stripe') then
    raise exception 'Choose simulated or stripe';
  end if;
  if p_mode = 'stripe' and (select live from public.app_settings where id = 1) is not true then
    raise exception 'Run go_live() before switching on real payments';
  end if;
  update public.app_settings set payments_mode = p_mode where id = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 5. confirm_clean: the client cannot book in stripe mode
-- ---------------------------------------------------------------------------
-- The endpoint from 20261130000018 keeps its body under a name no API role may call;
-- pay_prepare_checkout() and pay_finalize_checkout() use it, so a paid booking is validated
-- and written by exactly the code a simulated booking uses.
alter function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  rename to confirm_clean_checked;
revoke execute on function public.confirm_clean_checked(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  from public, anon, authenticated;

create function public.confirm_clean(
  p_request_id uuid, p_expected_total numeric, p_expected_deposit numeric, p_expected_cancel_hours numeric,
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
begin
  if private.payments_mode() = 'stripe' then
    raise exception 'Online payment is required to book';
  end if;
  return public.confirm_clean_checked(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

-- Books from a stored checkout payload as the current auth.uid(). The expected figures are
-- passed separately: the customer's own at prepare time, the session's at finalize time.
create function private.checkout_book(
  p_request_id uuid, p jsonb, p_total numeric, p_deposit numeric, p_cancel_hours numeric
) returns uuid
language plpgsql security definer set search_path = public as $$
begin
  return public.confirm_clean_checked(p_request_id, p_total, p_deposit, p_cancel_hours,
    p ->> 'p_booking_type', p ->> 'p_tier', p ->> 'p_address',
    (p ->> 'p_lat')::double precision, (p ->> 'p_lng')::double precision,
    (p ->> 'p_sqft')::integer, (p ->> 'p_bedrooms')::integer, (p ->> 'p_bathrooms')::numeric,
    case when jsonb_typeof(p -> 'p_flooring') = 'array'
         then array(select jsonb_array_elements_text(p -> 'p_flooring')) end,
    p ->> 'p_condition', (p ->> 'p_scheduled_window')::timestamptz, (p ->> 'p_scheduled_end')::timestamptz,
    p ->> 'p_layout_notes', p -> 'p_rooms', p ->> 'p_plan', coalesce(nullif(p ->> 'p_card_last4', ''), '4242'));
end $$;

-- Refuses a payload whose values cannot even be read, with one plain message.
create function private.checkout_payload_ok(p jsonb) returns boolean
language plpgsql stable set search_path = '' as $$
begin
  if jsonb_typeof(p) is distinct from 'object' then return false; end if;
  if p ? 'p_rooms' and jsonb_typeof(p -> 'p_rooms') not in ('array', 'null') then return false; end if;
  if p ? 'p_flooring' and jsonb_typeof(p -> 'p_flooring') not in ('array', 'null') then return false; end if;
  if exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p -> 'p_flooring') = 'array' then p -> 'p_flooring' else '[]'::jsonb end) f
             where jsonb_typeof(f) <> 'string') then return false; end if;
  perform (p ->> 'p_lat')::double precision, (p ->> 'p_lng')::double precision, (p ->> 'p_sqft')::integer,
          (p ->> 'p_bedrooms')::integer, (p ->> 'p_bathrooms')::numeric(3, 1),
          (p ->> 'p_scheduled_window')::timestamptz, (p ->> 'p_scheduled_end')::timestamptz,
          (p ->> 'p_expected_total')::numeric(10, 2), (p ->> 'p_expected_deposit')::numeric(10, 2),
          (p ->> 'p_expected_cancel_hours')::numeric;
  return true;
exception when others then
  return false;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Checkout: prepare, attach, finalize (service role only)
-- ---------------------------------------------------------------------------
create function public.pay_prepare_checkout(p_user uuid, p_request_id uuid, p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s checkout_sessions%rowtype; j jobs%rowtype; v_prev text[]; v_job uuid; v_superseded text;
  v_email text; v_name text; v_customer text;
begin
  if p_user is null or p_request_id is null then raise exception 'Missing checkout reference'; end if;
  if private.payments_mode() <> 'stripe' then raise exception 'Online payment is not available'; end if;
  select p.full_name, u.email into v_name, v_email
  from profiles p left join auth.users u on u.id = p.id
  where p.id = p_user and p.role = 'customer';
  if not found then raise exception 'Only customers can book'; end if;

  insert into checkout_sessions (id, customer_id, payload)
  values (p_request_id, p_user, coalesce(p_payload, '{}'::jsonb))
  on conflict (id) do nothing;
  select * into s from checkout_sessions where id = p_request_id for update;
  -- Somebody else's request id looks exactly like an unknown one.
  if s.customer_id <> p_user then raise exception 'Checkout not found'; end if;
  if s.status = 'booked' and s.job_id is not null then
    return jsonb_build_object('status', 'booked', 'request_id', s.id, 'job_id', s.job_id);
  end if;
  select id into v_job from jobs where customer_id = p_user and booking_request_id = p_request_id;
  if v_job is not null then
    return jsonb_build_object('status', 'booked', 'request_id', s.id, 'job_id', v_job);
  end if;
  if s.status in ('failed', 'booked', 'paid') then
    raise exception using errcode = 'CS006', message = 'This checkout has ended. Review your booking and try again.';
  end if;

  if not private.checkout_payload_ok(p_payload) then raise exception 'Invalid booking details'; end if;
  if (p_payload -> 'consent') is distinct from 'true'::jsonb then
    raise exception 'Please authorise the card to continue';
  end if;

  -- The real booking, as the customer, inside a block that is always rolled back: every rule
  -- confirm_clean applies is applied (and raises as it would), and nothing is written.
  v_prev := private.act_as(p_user);
  begin
    v_job := private.checkout_book(p_request_id, p_payload, (p_payload ->> 'p_expected_total')::numeric,
               (p_payload ->> 'p_expected_deposit')::numeric, (p_payload ->> 'p_expected_cancel_hours')::numeric);
    select * into strict j from jobs where id = v_job;
    raise exception using errcode = 'CSDRY', message = 'dry run';
  exception when sqlstate 'CSDRY' then
    null;
  end;
  perform private.act_restore(v_prev);

  -- An intent made for a different amount is never reused.
  if s.stripe_payment_intent_id is not null
     and private.chargeable_cents(s.deposit) is distinct from private.chargeable_cents(j.deposit_amount) then
    v_superseded := s.stripe_payment_intent_id;
  end if;
  update checkout_sessions set
    payload = p_payload, quote = j.quote, total = j.estimated_price, deposit = j.deposit_amount,
    stripe_payment_intent_id = case when v_superseded is null then stripe_payment_intent_id end,
    superseded_intents = case when v_superseded is null then superseded_intents
                              else array_append(superseded_intents, v_superseded) end,
    status = 'open', consent_at = now(), updated_at = now(), expires_at = now() + interval '2 hours'
  where id = s.id
  returning * into s;

  select customer_id into v_customer from private.stripe_customers where user_id = p_user;
  return jsonb_build_object(
    'status', 'open', 'request_id', s.id, 'quote', s.quote,
    'total', s.total, 'deposit', s.deposit,
    'total_cents', private.cents(s.total), 'deposit_cents', private.chargeable_cents(s.deposit),
    'intent_type', case when private.chargeable_cents(s.deposit) > 0 then 'payment' else 'setup' end,
    'stripe_customer_id', v_customer, 'stripe_payment_intent_id', s.stripe_payment_intent_id,
    'superseded_intent_id', v_superseded, 'email', v_email, 'full_name', v_name, 'expires_at', s.expires_at);
end $$;

-- What the complete route needs to find the intent to verify. NULL for an unknown request id
-- and for somebody else's alike.
create function public.pay_checkout(p_user uuid, p_request_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('status', s.status, 'job_id', s.job_id,
           'stripe_payment_intent_id', s.stripe_payment_intent_id, 'deposit_cents', private.chargeable_cents(s.deposit),
           'superseded_intent_ids', to_jsonb(s.superseded_intents))
  from checkout_sessions s
  where s.id = p_request_id and s.customer_id = p_user;
$$;

create function public.pay_attach_checkout_intent(
  p_request_id uuid, p_user uuid, p_intent_id text, p_stripe_customer_id text
) returns void
language plpgsql security definer set search_path = public as $$
declare s checkout_sessions%rowtype;
begin
  if coalesce(p_intent_id, '') = '' or coalesce(p_stripe_customer_id, '') = '' then
    raise exception 'Missing payment reference';
  end if;
  select * into s from checkout_sessions where id = p_request_id for update;
  if s.id is null or p_user is null or s.customer_id <> p_user or s.status <> 'open' or s.expires_at <= now() then
    raise exception 'Checkout not found';
  end if;
  insert into private.stripe_customers (user_id, customer_id) values (p_user, p_stripe_customer_id)
  on conflict do nothing;
  if (select customer_id from private.stripe_customers where user_id = p_user) is distinct from p_stripe_customer_id then
    raise exception using errcode = 'CS007', message = 'Your payment details changed. Please try again.';
  end if;
  if s.stripe_payment_intent_id is distinct from p_intent_id then
    if p_intent_id = any (s.superseded_intents)
       or exists (select 1 from checkout_sessions where stripe_payment_intent_id = p_intent_id)
       or exists (select 1 from payments where stripe_payment_intent_id = p_intent_id) then
      raise exception 'This payment belongs to another checkout';
    end if;
    update checkout_sessions set
      stripe_payment_intent_id = p_intent_id,
      superseded_intents = case when s.stripe_payment_intent_id is null then superseded_intents
                                else array_append(superseded_intents, s.stripe_payment_intent_id) end,
      updated_at = now()
    where id = s.id;
  end if;
end $$;

-- Money arrived but no booking can be made for it: queue its refund in the same transaction.
-- (A SetupIntent moved no money: nothing to refund.) Returns the task id, new or existing.
create function private.refund_unbooked(p_session uuid, p_customer uuid, p_intent text, p_amount_cents integer) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_task uuid;
begin
  if coalesce(p_amount_cents, 0) <= 0 then return null; end if;
  v_task := private.queue_task(null, p_session, p_customer, 'refund', p_amount_cents / 100.0, p_intent);
  if v_task is null then
    select id into v_task from public.payment_tasks
    where kind = 'refund' and job_id is null and stripe_intent_id = p_intent;
  end if;
  return v_task;
end $$;

-- Called by the routes the moment Stripe says the intent succeeded, in its own transaction,
-- before pay_finalize_checkout(). It makes "paid, not booked yet" a fact the database knows,
-- so that if the finalize call never completes, the cron sweep finishes the job (books, or
-- refunds) and the owner hears about it. A no-op for anything but the session's current
-- intent on a session that is still open.
create function public.pay_mark_checkout_paid(
  p_request_id uuid, p_intent_id text, p_amount_cents integer, p_card_brand text, p_card_last4 text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_request_id is null or coalesce(p_intent_id, '') = '' or p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'Missing payment reference';
  end if;
  update checkout_sessions set status = 'paid', paid_at = now(), paid_amount_cents = p_amount_cents,
    paid_brand = private.clean_brand(p_card_brand),
    paid_last4 = case when p_card_last4 ~ '^[0-9]{4}$' then p_card_last4 end, updated_at = now()
  where id = p_request_id and stripe_payment_intent_id = p_intent_id and status in ('open', 'expired');
  if found then return; end if;
  -- Already marked: the amount Stripe still holds can only have gone down since (somebody
  -- refunded part or all of it in Stripe). The lower figure replaces the stored one, so the
  -- sweep never books against money that has gone back.
  update checkout_sessions set paid_amount_cents = p_amount_cents, updated_at = now()
  where id = p_request_id and stripe_payment_intent_id = p_intent_id and status = 'paid'
    and p_amount_cents < paid_amount_cents;
end $$;

create function public.pay_finalize_checkout(
  p_request_id uuid, p_intent_id text, p_amount_cents integer, p_card_brand text, p_card_last4 text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s checkout_sessions%rowtype; j jobs%rowtype; v_prev text[]; v_job uuid; v_task uuid;
  v_fail text; v_reason text; v_brand text := private.clean_brand(p_card_brand);
  v_last4 text := case when p_card_last4 ~ '^[0-9]{4}$' then p_card_last4 end; n integer;
begin
  if p_request_id is null or coalesce(p_intent_id, '') = '' or p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'Missing payment reference';
  end if;
  -- The row lock makes the client's call and the webhook's call take turns.
  select * into s from checkout_sessions where id = p_request_id for update;
  if s.id is null then raise exception 'Checkout not found'; end if;

  if s.stripe_payment_intent_id is distinct from p_intent_id then
    -- An earlier intent of this checkout that was paid anyway: refund it, leave the session
    -- (and its current intent) alone. Anything else is not ours to touch.
    if not (p_intent_id = any (s.superseded_intents)) then
      raise exception 'This payment does not belong to this checkout';
    end if;
    v_task := private.refund_unbooked(s.id, s.customer_id, p_intent_id, p_amount_cents);
    return jsonb_build_object('job_id', null, 'status', 'amount_mismatch',
      'reason', 'This payment was replaced by a newer one', 'refund_task_id', v_task);
  end if;

  if s.status = 'booked' and s.job_id is not null then
    return jsonb_build_object('job_id', s.job_id, 'status', 'booked', 'reason', null, 'refund_task_id', null);
  end if;
  if s.status = 'failed' then
    return jsonb_build_object('job_id', null, 'status', coalesce(s.fail_status, 'quote_changed'),
      'reason', s.fail_reason, 'refund_task_id', s.refund_task_id);
  end if;
  if s.status = 'booked' then raise exception 'Checkout not found'; end if; -- its job was deleted

  if s.deposit is null or private.chargeable_cents(s.deposit) <> p_amount_cents then
    v_fail := 'amount_mismatch';
    v_reason := 'The amount paid does not match the deposit';
  else
    -- The same booking code as a simulated checkout, as the customer, against the figures the
    -- customer paid for. A changed price is CS001 there; any refusal leaves no job behind.
    v_prev := private.act_as(s.customer_id);
    begin
      v_job := private.checkout_book(s.id, s.payload, s.total, s.deposit, (s.quote ->> 'cancel_free_hours')::numeric);
      select * into strict j from jobs where id = v_job;
      if private.chargeable_cents(j.deposit_amount) <> p_amount_cents then
        raise exception using errcode = 'CS001', message = 'Your quote changed. Review the updated estimate before confirming.';
      end if;
    exception when others then
      -- Only refusals written for the customer close the checkout; anything else (deadlock,
      -- a bug) is raised so the caller retries instead of refunding a good payment.
      if sqlstate <> 'P0001' and sqlstate not like 'CS%' then raise; end if;
      v_job := null;
      v_fail := 'quote_changed';
      v_reason := sqlerrm;
    end;
    perform private.act_restore(v_prev);
  end if;

  if v_fail is not null then
    v_task := private.refund_unbooked(s.id, s.customer_id, p_intent_id, p_amount_cents);
    update checkout_sessions set status = 'failed', fail_status = v_fail, fail_reason = left(v_reason, 300),
      refund_task_id = v_task, updated_at = now()
    where id = s.id;
    return jsonb_build_object('job_id', null, 'status', v_fail, 'reason', left(v_reason, 300), 'refund_task_id', v_task);
  end if;

  update profiles set card_brand = coalesce(v_brand, card_brand), card_last4 = coalesce(v_last4, card_last4),
    card_consent_at = coalesce(s.consent_at, now())
  where id = s.customer_id;
  update jobs set payments_mode = 'stripe', deposit_status = 'paid' where id = v_job;
  -- A deposit under 50 cents cannot be charged: it is waived (shown, never counted as paid).
  update payments set
    status = case when p_amount_cents = 0 and amount > 0 then 'cancelled' else 'succeeded' end,
    stripe_payment_intent_id = case when p_amount_cents > 0 then p_intent_id end,
    method_label = case when p_amount_cents = 0 and amount > 0 then 'Waived (under $0.50)' else private.card_label(s.customer_id) end,
    updated_at = now()
  where job_id = v_job and kind = 'deposit';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'Booking did not record exactly one deposit'; end if;
  update checkout_sessions set status = 'booked', job_id = v_job, updated_at = now() where id = s.id;
  return jsonb_build_object('job_id', v_job, 'status', 'booked', 'reason', null, 'refund_task_id', null);
end $$;

-- What a completed card clean still owes: its price less everything kept so far (succeeded
-- charges and offline payments, less refunds sent or on their way).
create function private.job_owed(p_job_id uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select j.estimated_price
       - (select coalesce(sum(p.amount), 0) from payments p
          where p.job_id = j.id and p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment'))
       - (select coalesce(sum(p.amount), 0) from payments p
          where p.job_id = j.id and p.kind = 'refund' and p.status in ('pending', 'refunded', 'succeeded'))
  from jobs j where j.id = p_job_id;
$$;

-- Lowers a waiting charge of a completed clean to what is still owed (never raises it), or
-- waives it when that is under 50 cents. Only for a task that is certainly not with Stripe:
-- queued, or failed after a definite decline — never processing, never outcome-unknown, whose
-- amount is the amount Stripe was asked for. The caller holds the row lock on the job.
create function private.trim_charge_to_owed(p_task_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare t payment_tasks%rowtype; j jobs%rowtype; v_owed numeric;
begin
  select * into t from payment_tasks where id = p_task_id for update;
  if t.id is null or t.job_id is null or t.kind not in ('balance', 'deposit_visit')
     or t.status not in ('queued', 'failed') or t.outcome_unknown then
    return;
  end if;
  select * into j from jobs where id = t.job_id;
  if j.status <> 'completed' then return; end if;
  v_owed := private.job_owed(j.id);
  if v_owed >= t.amount then return; end if;
  if private.chargeable_cents(v_owed) = 0 then
    update payment_tasks set status = 'cancelled', updated_at = now() where id = t.id;
    update payments set status = 'cancelled', updated_at = now(),
      method_label = case when v_owed > 0 then 'Waived (under $0.50)' else method_label end
    where id = t.payment_id and status in ('pending', 'failed');
    if t.kind = 'balance' then
      update jobs set balance_status = 'paid' where id = j.id;
    else
      update jobs set deposit_status = 'paid' where id = j.id;
    end if;
    return;
  end if;
  update payment_tasks set amount = v_owed, updated_at = now() where id = t.id;
  update payments set amount = v_owed, updated_at = now() where id = t.payment_id and status in ('pending', 'failed');
end $$;

-- Before tasks are handed out: a waiting charge of a completed clean is brought down to what
-- is owed now (a deposit declined before the price was approved below it, a retry after the
-- owner found no charge in Stripe). Lock order: job, then task.
create function private.trim_due_charges() returns void
language plpgsql security definer set search_path = public as $$
declare c record;
begin
  for c in select t.id, t.job_id from payment_tasks t join jobs j on j.id = t.job_id
           where t.status = 'queued' and t.next_attempt_at <= now() and t.kind in ('balance', 'deposit_visit')
             and j.status = 'completed'
           order by t.id
  loop
    perform 1 from jobs where id = c.job_id for update;
    perform private.trim_charge_to_owed(c.id);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Approval, cancellation and no-show follow the job's money path
-- ---------------------------------------------------------------------------
-- Simulated jobs: unchanged from 20261127000010. Stripe jobs: the balance becomes a pending
-- payment and a task; the job still completes.
create or replace function public.finalize_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_job jobs%rowtype; pl subscription_plans%rowtype; v_balance numeric; v_credits int := 0; v_activated text;
  v_stripe boolean; v_task uuid; v_payment uuid; v_intent text;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.status <> 'pending_review' then raise exception 'Job is not awaiting review'; end if;
  v_stripe := v_job.payments_mode = 'stripe';
  v_balance := v_job.estimated_price - v_job.deposit_amount;
  if not v_stripe then
    update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null where id = p_job_id;
    if v_balance <> 0 then
      insert into payments (job_id, customer_id, amount, kind) values (p_job_id, v_job.customer_id, v_balance, 'balance');
    end if;
  else
    update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null,
      balance_status = case when private.chargeable_cents(v_balance) > 0 then 'due' else 'paid' end
    where id = p_job_id;
    if v_balance > 0 and private.chargeable_cents(v_balance) = 0 then
      -- Under 50 cents cannot be charged: waived, shown on the receipt, never counted as paid.
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (p_job_id, v_job.customer_id, v_balance, 'balance', 'cancelled', 'Waived (under $0.50)');
    elsif v_balance < 0 and v_job.deposit_status is distinct from 'paid' then
      -- The price ended below a deposit that has not been collected yet: collect what is owed,
      -- not the deposit. Only a task that is certainly not with Stripe is rewritten (queued, or
      -- failed after a definite decline). A processing or outcome-unknown task keeps the amount
      -- that was sent to Stripe: if it turns out to have been charged, that amount is recorded
      -- and the excess refunded (apply_task_result).
      perform private.trim_charge_to_owed(id) from payment_tasks
      where job_id = p_job_id and kind = 'deposit_visit'; -- the function leaves processing / unknown ones alone
    elsif v_balance > 0 then
      v_task := private.queue_task(p_job_id, null, v_job.customer_id, 'balance', v_balance, null);
      if v_task is null then raise exception 'A balance payment already exists for this clean'; end if;
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (p_job_id, v_job.customer_id, v_balance, 'balance', 'pending', private.card_label(v_job.customer_id))
      returning id into v_payment;
      update payment_tasks set payment_id = v_payment where id = v_task;
    elsif v_balance < 0 and v_job.deposit_status = 'paid' then
      -- An approved scope change brought the price below the deposit: return the difference.
      select stripe_payment_intent_id into v_intent from payments
      where job_id = p_job_id and kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id is not null;
      if v_intent is not null then
        v_task := private.queue_task(p_job_id, null, v_job.customer_id, 'refund', -v_balance, v_intent);
        if v_task is not null then
          insert into payments (job_id, customer_id, amount, kind, status, method_label)
          values (p_job_id, v_job.customer_id, v_balance, 'refund', 'pending', private.card_label(v_job.customer_id))
          returning id into v_payment;
          update payment_tasks set payment_id = v_payment where id = v_task;
        end if;
      end if;
    end if;
  end if;
  if v_job.booking_type = 'baseline_deep' then
    if v_job.plan_id is not null then
      select * into pl from subscription_plans where id = v_job.plan_id;
      v_credits := pl.deep_credits_per_year; v_activated := v_job.plan_id;
    end if;
    update profiles set baseline_job_id = p_job_id,
      subscription_status = case when v_job.plan_id is not null then 'active' else subscription_status end,
      subscription_plan = coalesce(v_job.plan_id, subscription_plan),
      clean_credits = clean_credits + v_credits
    where id = v_job.customer_id;
  end if;
  return jsonb_build_object('job_id', p_job_id, 'balance_charged', v_balance, 'baseline_locked', v_job.booking_type = 'baseline_deep',
    'plan_activated', v_activated, 'credits_added', v_credits);
end $$;

-- The deposit side of a cancellation. The refund-or-forfeit decision is the caller's and is
-- unchanged; this only records it. The caller holds the row lock on the job.
--   simulated job: the refund / forfeit row, exactly as before.
--   stripe job:    refund  -> a pending refund payment + a refund task against the deposit intent;
--                  forfeit -> a forfeit row (the money was already taken);
--                  deposit never collected (plan visit still due) -> nothing to record.
create function private.cancel_deposit(p_job_id uuid, p_refund boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_intent text; v_task uuid; v_payment uuid; v_taken boolean;
begin
  select * into v_job from jobs where id = p_job_id;
  if v_job.payments_mode <> 'stripe' then
    insert into payments (job_id, customer_id, amount, kind)
    values (v_job.id, v_job.customer_id, case when p_refund then -v_job.deposit_amount else v_job.deposit_amount end,
            case when p_refund then 'refund' else 'forfeit' end);
    return;
  end if;
  if v_job.deposit_amount <= 0 then return; end if;
  v_taken := v_job.deposit_status = 'paid'
             and exists (select 1 from payments where job_id = v_job.id and kind in ('deposit', 'adjustment')
                                                  and status = 'succeeded' and amount > 0);
  if not v_taken then
    -- Nothing was collected (a plan visit whose deposit is still due, or a waived deposit), so
    -- there is nothing to refund. A late cancellation or no-show would have kept the deposit:
    -- that is recorded as a forfeit that was *not collected*, for the owner to decide about
    -- (owner_overview().uncollected_forfeits). It is never charged automatically.
    if not p_refund and v_job.deposit_status in ('due', 'failed', 'checking') then
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (v_job.id, v_job.customer_id, v_job.deposit_amount, 'forfeit', 'cancelled', 'Not collected');
    end if;
    return;
  end if;
  if not p_refund then
    insert into payments (job_id, customer_id, amount, kind, method_label)
    values (v_job.id, v_job.customer_id, v_job.deposit_amount, 'forfeit', private.card_label(v_job.customer_id));
    return;
  end if;
  select stripe_payment_intent_id into v_intent from payments
  where job_id = v_job.id and kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id is not null;
  if v_intent is null then
    -- Paid some other way (marked paid offline): the owner returns it by hand.
    insert into payments (job_id, customer_id, amount, kind, status, failure_message, method_label)
    values (v_job.id, v_job.customer_id, -v_job.deposit_amount, 'refund', 'failed',
            'No online payment to refund. Refund this deposit by hand.', 'Paid offline');
    return;
  end if;
  v_task := private.queue_task(v_job.id, null, v_job.customer_id, 'refund', v_job.deposit_amount, v_intent);
  if v_task is null then return; end if; -- a refund for this job is already on its way
  insert into payments (job_id, customer_id, amount, kind, status, method_label)
  values (v_job.id, v_job.customer_id, -v_job.deposit_amount, 'refund', 'pending', private.card_label(v_job.customer_id))
  returning id into v_payment;
  update payment_tasks set payment_id = v_payment where id = v_task;
end $$;

-- Unchanged from 20261128000012 except that the deposit row is written by cancel_deposit().
create or replace function public.cancel_job(p_job_id uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; free_hours numeric; hrs numeric; refunded boolean;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be cancelled'; end if;
  free_hours := coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48);
  hrs := extract(epoch from (v_job.scheduled_window - now())) / 3600;
  refunded := hrs >= free_hours;
  perform private.cancel_deposit(v_job.id, refunded);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason where id = v_job.id;
  return jsonb_build_object('refunded', refunded, 'deposit', v_job.deposit_amount, 'hours_before', round(hrs, 1),
    'cancel_free_hours', free_hours);
end $$;

-- Unchanged from 20261130000017 except that the deposit row is written by cancel_deposit().
create or replace function public.owner_close_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  perform private.cancel_deposit(v_job.id, p_refund);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason, auto_approve_at = null
  where id = v_job.id;
  return jsonb_build_object('refunded', p_refund, 'deposit', v_job.deposit_amount);
end $$;

-- Whatever cancels a job also cancels the charges still waiting for it. A charge already
-- handed to Stripe (processing) is left alone: pay_complete_payment_task() refunds it if it
-- turns out to have succeeded. Not wrapped in an exception handler on purpose.
create function public.jobs_cancel_payment_tasks() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update payments set status = 'cancelled', updated_at = now()
  where status in ('pending', 'failed')
    and id in (select payment_id from payment_tasks
               where job_id = new.id and kind in ('balance', 'deposit_visit') and status = 'queued');
  update payment_tasks set status = 'cancelled', updated_at = now()
  where job_id = new.id and kind in ('balance', 'deposit_visit') and status = 'queued';
  return null;
end $$;

create trigger jobs_cancel_payment_tasks after update on public.jobs
  for each row
  when (new.status = 'cancelled' and old.status is distinct from new.status)
  execute function public.jobs_cancel_payment_tasks();

-- ---------------------------------------------------------------------------
-- 8. Payment tasks: claim, complete, retry (service role only)
-- ---------------------------------------------------------------------------
create function public.pay_claim_payment_tasks(p_limit integer) returns setof jsonb
language plpgsql security definer set search_path = public as $$
declare t payment_tasks%rowtype; v_limit integer := least(greatest(coalesce(p_limit, 20), 0), 20);
begin
  perform private.park_unknown_tasks();
  perform private.trim_due_charges();
  for t in
    select * from payment_tasks
    where (status = 'queued' and next_attempt_at <= now())
       -- An attempt whose result never came back is taken again, as the same attempt — but
       -- only while Stripe still holds its idempotency key (see park_unknown_tasks).
       -- (A charge whose job is gone has nobody to charge: it only waits for its result.)
       or (status = 'processing' and claimed_at < now() - interval '10 minutes'
           and coalesce(attempt_started_at, claimed_at) > now() - interval '23 hours'
           and (job_id is not null or kind = 'refund'))
    order by next_attempt_at, id
    limit v_limit
    for update skip locked
  loop
    update payment_tasks set status = 'processing', claimed_at = now(), tries = tries + 1, updated_at = now(),
      attempt_started_at = case when t.status = 'queued' then now() else coalesce(attempt_started_at, claimed_at, now()) end
    where id = t.id;
    return next jsonb_build_object(
      'task_id', t.id, 'kind', t.kind, 'job_id', t.job_id, 'checkout_session_id', t.checkout_session_id,
      'customer_id', t.customer_id, 'amount_cents', private.cents(t.amount), 'currency', 'usd',
      'stripe_customer_id', (select customer_id from private.stripe_customers where user_id = t.customer_id),
      'payment_intent_id', case when t.kind = 'refund' then t.stripe_intent_id end,
      'attempt', t.attempts + 1,
      -- The same attempt always carries the same key, so a repeated request cannot charge twice.
      'idempotency_key', case when t.kind = 'refund' then 'refund:' || t.id::text
                              else 'task:' || t.id::text || ':' || (t.attempts + 1)::text end);
  end loop;
end $$;

-- Applies the outcome of one attempt. p_ok = true is applied unless the task is already done
-- (money that moved is always recorded); a failure is applied only to a processing task.
--   p_retryable = true  -> a definite decline of this attempt: again after 1 day, then 2 more
--                          days (day 3), then final.
--   p_retryable = false -> final now.
create function private.apply_task_result(
  p_task_id uuid, p_ok boolean, p_ref text, p_error text, p_retryable boolean
) returns void
language plpgsql security definer set search_path = public as $$
declare
  t payment_tasks%rowtype; j jobs%rowtype; v_job_id uuid; v_label text; v_final boolean; v_step integer;
  v_error text := left(coalesce(nullif(btrim(p_error), ''), 'The payment did not go through'), 300);
  v_refund uuid; v_payment uuid; v_excess numeric; r record;
begin
  select job_id into v_job_id from payment_tasks where id = p_task_id;
  if not found then raise exception 'Payment task not found'; end if;
  if p_ok is null then raise exception 'Missing payment result'; end if;
  if v_job_id is not null then
    select * into j from jobs where id = v_job_id for update; -- job before task, as everywhere
  end if;
  select * into t from payment_tasks where id = p_task_id for update;
  if t.status = 'done' then
    -- A second, different charge for a task that is already paid (an owner retried after an
    -- unknown outcome and both went through): never kept — it is refunded in full.
    if p_ok and t.kind <> 'refund' and coalesce(p_ref, '') <> ''
       and (exists (select 1 from payments where id = t.payment_id and stripe_payment_intent_id is distinct from p_ref)
            or (t.job_id is null and t.stripe_intent_id is distinct from p_ref))
       and not exists (select 1 from payments where stripe_payment_intent_id = p_ref)
       and not exists (select 1 from payment_tasks where kind = 'refund' and stripe_intent_id = p_ref) then
      perform private.queue_task(null, null, t.customer_id, 'refund', t.amount, p_ref);
    end if;
    return;
  end if;
  if j.id is not null then v_label := public.notify_job_label(j.booking_type, j.service_tier); end if;

  if p_ok then
    if coalesce(p_ref, '') = '' then raise exception 'Missing payment reference'; end if;
    if t.kind = 'refund' then
      update payments set status = 'refunded', stripe_refund_id = p_ref, failure_message = null,
        attempts = t.attempts + 1, updated_at = now()
      where id = t.payment_id;
      update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false, updated_at = now()
      where id = t.id;
      perform public.notify(t.customer_id, 'refund_issued', 'Your refund is on its way',
        format('We refunded %s to your card. It can take a few days to show on your statement.', private.money(t.amount)), t.job_id);
      return;
    end if;

    if t.job_id is null then
      -- The job (and usually the account) was deleted while this charge was with Stripe. The
      -- money is recorded on the task itself and goes straight back.
      update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false,
        stripe_intent_id = p_ref, updated_at = now()
      where id = t.id;
      if not exists (select 1 from payment_tasks where kind = 'refund' and stripe_intent_id = p_ref) then
        perform private.queue_task(null, null, t.customer_id, 'refund', t.amount, p_ref);
      end if;
      return;
    end if;
    update payments set status = 'succeeded', stripe_payment_intent_id = p_ref, failure_message = null,
      attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id;
    update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false, updated_at = now()
    where id = t.id;
    if j.status = 'cancelled' or t.status = 'cancelled' then
      -- The clean was cancelled (or settled another way) while the charge was with Stripe:
      -- give it straight back.
      v_refund := private.queue_task(j.id, null, t.customer_id, 'refund', t.amount, p_ref);
      if v_refund is not null then
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (j.id, t.customer_id, -t.amount, 'refund', 'pending', private.card_label(t.customer_id))
        returning id into v_payment;
        update payment_tasks set payment_id = v_payment where id = v_refund;
      end if;
      return;
    end if;
    if t.kind = 'balance' then
      update jobs set balance_status = 'paid' where id = j.id;
    else
      update jobs set deposit_status = 'paid' where id = j.id;
    end if;
    perform public.notify(t.customer_id, 'payment_succeeded', 'Payment received',
      format('We charged %s to your card for %s. Thank you!', private.money(t.amount),
             case when t.kind = 'balance' then 'the balance of your ' || v_label
                  else 'the deposit on your upcoming ' || v_label end), j.id);
    -- A finished clean never keeps more than its price: whatever this charge took beyond it
    -- (a visit deposit collected after the price was approved below it) goes back.
    if j.status = 'completed' then
      v_excess := least(-private.job_owed(j.id), t.amount);
      if v_excess > 0 then
        v_refund := private.queue_task(j.id, null, t.customer_id, 'refund', v_excess, p_ref);
        if v_refund is null then
          -- the job already has a refund task: this one stands alone
          v_refund := private.queue_task(null, null, t.customer_id, 'refund', v_excess, p_ref);
        end if;
        if v_refund is not null then
          insert into payments (job_id, customer_id, amount, kind, status, method_label)
          values (j.id, t.customer_id, -v_excess, 'refund', 'pending', private.card_label(t.customer_id))
          returning id into v_payment;
          update payment_tasks set payment_id = v_payment where id = v_refund;
        end if;
      end if;
    end if;
    return;
  end if;

  if t.status <> 'processing' then return; end if;
  v_step := t.schedule_step + 1;
  if t.kind <> 'refund' and j.status = 'cancelled' then
    -- Nothing is owed on a cancelled clean: no retry, nobody is asked to pay.
    update payment_tasks set status = 'cancelled', attempts = attempts + 1, last_error = v_error, updated_at = now()
    where id = t.id;
    update payments set status = 'cancelled', failure_message = v_error, attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id and status <> 'succeeded';
    return;
  end if;
  if t.kind <> 'refund' and t.job_id is null then
    -- Its job is gone: nobody to charge again. It stays, failed, for the owner to write off.
    update payment_tasks set status = 'failed', attempts = attempts + 1, last_error = v_error, updated_at = now()
    where id = t.id;
    return;
  end if;
  v_final := coalesce(p_retryable, false) is not true or v_step >= 3;
  update payment_tasks set
    status = case when v_final then 'failed' else 'queued' end,
    attempts = attempts + 1, schedule_step = v_step, last_error = v_error,
    next_attempt_at = case when v_final then next_attempt_at
                           when v_step = 1 then now() + interval '1 day'
                           else now() + interval '2 days' end,
    updated_at = now()
  where id = t.id;
  update payments set status = 'failed', failure_message = v_error, attempts = t.attempts + 1, updated_at = now()
  where id = t.payment_id and status <> 'succeeded';

  if t.kind = 'refund' then
    -- The customer is not asked to do anything about a refund; the owner is.
    if v_final then
      for r in select id from profiles where role = 'owner' order by id loop
        perform public.notify(r.id, 'payment_failed', 'A refund could not be sent',
          format('The %s refund could not be sent automatically. Refund it from the Stripe dashboard.', private.money(t.amount)), t.job_id);
      end loop;
    end if;
    return;
  end if;
  if t.kind = 'balance' then
    update jobs set balance_status = 'failed' where id = j.id;
  else
    update jobs set deposit_status = 'failed' where id = j.id;
  end if;
  perform public.notify(t.customer_id, 'payment_failed', 'Your payment didn''t go through',
    format('We couldn''t charge %s for %s. Update your card in the app%s', private.money(t.amount),
           case when t.kind = 'balance' then 'the balance of your ' || v_label
                else 'the deposit on your upcoming ' || v_label end,
           case when v_final then '.' else ' and we''ll try again.' end), j.id);
  for r in select id from profiles where role = 'owner' order by id loop
    perform public.notify(r.id, 'payment_failed', 'A payment failed',
      format('A %s %s for a %s failed%s', private.money(t.amount),
             case when t.kind = 'balance' then 'balance' else 'visit deposit' end, v_label,
             case when v_final then ' for the last time. Retry it or mark it paid offline.'
                  else '. It will be retried automatically.' end), j.id);
  end loop;
  -- A plan visit nobody could be charged for does not go ahead (unless it already started).
  if v_final and t.kind = 'deposit_visit' and j.status in ('open', 'accepted') then
    update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Payment failed', auto_approve_at = null
    where id = j.id;
  end if;
end $$;

create function public.pay_complete_payment_task(
  p_task_id uuid, p_ok boolean, p_intent_or_refund_id text, p_error text, p_retryable boolean
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform private.apply_task_result(p_task_id, p_ok, p_intent_or_refund_id, p_error, p_retryable);
end $$;

-- Starts the retry schedule again for a failed (or waiting-to-retry) balance / visit deposit.
create function private.retry_job_payment(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; t payment_tasks%rowtype; n integer := 0;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if exists (select 1 from payment_tasks where job_id = j.id and outcome_unknown and status = 'failed') then
    raise exception 'The last charge may have gone through. It has to be checked in Stripe before it can be retried.';
  end if;
  for t in select * from payment_tasks
           where job_id = j.id and kind in ('balance', 'deposit_visit')
             and (status = 'failed' or (status = 'queued' and schedule_step > 0))
           order by id for update
  loop
    continue when j.status = 'cancelled';
    update payment_tasks set status = 'queued', schedule_step = 0, next_attempt_at = now(), updated_at = now()
    where id = t.id;
    update payments set status = 'pending', updated_at = now() where id = t.payment_id and status = 'failed';
    if t.kind = 'balance' then
      update jobs set balance_status = 'due' where id = j.id;
    else
      update jobs set deposit_status = 'due' where id = j.id;
    end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Nothing to retry'; end if;
  perform private.kick_payments_once();
end $$;

-- The customer's own retry (after updating the card): at most three per clean in 24 hours,
-- so a card that keeps failing is not hammered. The owner's retry is not limited.
create function public.pay_queue_balance_retry(p_user uuid, p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  perform 1 from jobs where id = p_job_id and customer_id = p_user for update;
  if p_user is null or not found then raise exception 'Not your job'; end if;
  select count(*) into n from payment_tasks t, unnest(t.customer_retries) as x(at)
  where t.job_id = p_job_id and x.at > now() - interval '24 hours';
  if n >= 3 then
    raise exception 'That''s the limit for today. Please contact BrightClean and we''ll sort it out.';
  end if;
  perform private.retry_job_payment(p_job_id);
  update payment_tasks set customer_retries = array_append(customer_retries, now())
  where id = (select id from payment_tasks
              where job_id = p_job_id and kind in ('balance', 'deposit_visit') and status = 'queued'
              order by updated_at desc, id limit 1);
end $$;

create function public.owner_retry_payment(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  perform private.retry_job_payment(p_job_id);
end $$;

-- The customer paid some other way (cash, cheque, a card taken by phone). Closes whatever is
-- still owed on the job and records it as a succeeded adjustment with the owner's note.
create function public.owner_mark_paid_offline(p_job_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; t payment_tasks%rowtype; n integer := 0; v_payment uuid;
  v_note text := nullif(left(btrim(coalesce(p_note, ''), E' \t\r\n'), 500), '');
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if exists (select 1 from payment_tasks
             where job_id = j.id and kind in ('balance', 'deposit_visit') and status = 'processing') then
    raise exception 'A charge is in progress. Try again in a few minutes.';
  end if;
  for t in select * from payment_tasks
           where job_id = j.id and kind in ('balance', 'deposit_visit') and status in ('queued', 'failed')
           order by id for update
  loop
    update payment_tasks set status = 'cancelled', outcome_unknown = false, updated_at = now() where id = t.id;
    update payments set status = 'cancelled', updated_at = now() where id = t.payment_id and status <> 'succeeded';
    insert into payments (job_id, customer_id, amount, kind, status, method_label)
    values (j.id, j.customer_id, t.amount, 'adjustment', 'succeeded', 'Paid offline')
    returning id into v_payment;
    if v_note is not null then
      insert into payment_owner_notes (payment_id, note) values (v_payment, v_note);
    end if;
    if t.kind = 'balance' then
      update jobs set balance_status = 'paid' where id = j.id;
    else
      update jobs set deposit_status = 'paid' where id = j.id;
    end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Nothing is owed on this clean'; end if;
end $$;

-- The owner's own notes on a clean's payments (written by owner_mark_paid_offline).
create function public.owner_payment_notes(p_job_id uuid)
returns table (payment_id uuid, note text, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return query
    select n.payment_id, n.note, n.created_at
    from payment_owner_notes n join payments p on p.id = n.payment_id
    where p.job_id = p_job_id
    order by n.created_at, n.payment_id;
end $$;

-- An unpaid amount whose clean (and usually whose customer) no longer exists can only be
-- written off: there is no job to mark paid and nobody to charge.
create function public.owner_write_off_payment(p_task_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  update payment_tasks set status = 'cancelled', outcome_unknown = false,
    last_error = left(coalesce(last_error || ' — ', '') || 'Written off', 300), updated_at = now()
  where id = p_task_id and job_id is null and kind in ('balance', 'deposit_visit') and status = 'failed';
  if not found then
    if exists (select 1 from payment_tasks where id = p_task_id and job_id is null and status = 'processing') then
      raise exception 'This charge is still with Stripe. It can be written off once its result is known.';
    end if;
    raise exception 'Nothing to write off';
  end if;
end $$;

-- A parked task (outcome unknown) moves again only on the owner's word, after looking in Stripe:
--   p_charged = true  -> Stripe shows the charge / refund: recorded with its Stripe id, done.
--   p_charged = false -> Stripe shows nothing: queued again as a new attempt (new idempotency key).
-- Should Stripe turn out to have charged after all, the second charge to be reported is
-- refunded automatically (apply_task_result).
create function public.owner_resolve_unknown_payment(p_job_id uuid, p_charged boolean, p_stripe_id text default null) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; t payment_tasks%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_charged is null then raise exception 'Say whether Stripe shows the payment'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  select * into t from payment_tasks
  where job_id = j.id and outcome_unknown and status = 'failed' order by id limit 1 for update;
  if t.id is null then raise exception 'Nothing to resolve on this clean'; end if;
  if p_charged then
    if coalesce(btrim(p_stripe_id), '') !~ '^(pi|re|pyr)_[A-Za-z0-9_]+$' then
      raise exception 'Enter the payment id from Stripe (it starts with pi_ or re_)';
    end if;
    perform private.apply_task_result(t.id, true, btrim(p_stripe_id), null, false);
    return;
  end if;
  update payment_tasks set status = 'queued', outcome_unknown = false, schedule_step = 0, next_attempt_at = now(),
    updated_at = now()
  where id = t.id;
  update payments set status = 'pending', failure_message = null, updated_at = now()
  where id = t.payment_id and status = 'failed';
  if j.status <> 'cancelled' then
    if t.kind = 'balance' then
      update jobs set balance_status = 'due' where id = j.id;
    elsif t.kind = 'deposit_visit' then
      update jobs set deposit_status = 'due' where id = j.id;
    end if;
  end if;
  perform private.kick_payments_once();
end $$;

-- ---------------------------------------------------------------------------
-- 9. Webhook helpers, cards and customers (service role only)
-- ---------------------------------------------------------------------------
create function public.pay_record_stripe_event(p_id text, p_type text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(p_id, '') = '' then raise exception 'Missing event id'; end if;
  insert into stripe_events (id, type) values (p_id, left(p_type, 100)) on conflict (id) do nothing;
  return found;
end $$;

create function public.pay_forget_stripe_event(p_id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from stripe_events where id = p_id;
end $$;

create function public.pay_payment_by_intent(p_intent_id text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare s checkout_sessions%rowtype; p payments%rowtype;
begin
  if coalesce(p_intent_id, '') = '' then return null; end if;
  select * into s from checkout_sessions where stripe_payment_intent_id = p_intent_id;
  if s.id is null then
    select * into s from checkout_sessions where superseded_intents @> array[p_intent_id] order by created_at limit 1;
  end if;
  if s.id is not null then
    return jsonb_build_object('type', 'checkout', 'request_id', s.id, 'user_id', s.customer_id, 'status', s.status,
      'job_id', s.job_id, 'deposit_cents', private.chargeable_cents(s.deposit),
      'superseded', s.stripe_payment_intent_id is distinct from p_intent_id);
  end if;
  select * into p from payments where stripe_payment_intent_id = p_intent_id;
  if p.id is null then return null; end if;
  return jsonb_build_object('type', 'payment', 'payment_id', p.id, 'job_id', p.job_id, 'customer_id', p.customer_id,
    'kind', p.kind, 'status', p.status, 'amount_cents', private.cents(p.amount),
    'task_id', (select id from payment_tasks where payment_id = p.id order by created_at desc limit 1));
end $$;

-- Webhook result for an intent already recorded on a balance / visit payment. Never turns a
-- succeeded payment into anything else; an unknown intent is ignored.
create function public.pay_mark_intent_result(p_intent_id text, p_ok boolean, p_error text) returns void
language plpgsql security definer set search_path = public as $$
declare p payments%rowtype; v_task uuid;
begin
  if coalesce(p_intent_id, '') = '' or p_ok is null then return; end if;
  select * into p from payments where stripe_payment_intent_id = p_intent_id;
  if p.id is null or p.kind not in ('balance', 'deposit') or p.status = 'succeeded' then return; end if;
  select id into v_task from payment_tasks
  where payment_id = p.id and kind in ('balance', 'deposit_visit') order by created_at desc limit 1;
  if v_task is null then return; end if;
  perform private.apply_task_result(v_task, p_ok, p_intent_id, p_error, true);
end $$;

create function public.pay_customer(p_user uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('user_id', p.id, 'email', u.email, 'full_name', p.full_name, 'role', p.role,
           'stripe_customer_id', c.customer_id, 'card_brand', p.card_brand, 'card_last4', p.card_last4,
           'card_consent_at', p.card_consent_at, 'payments_mode', a.payments_mode, 'live', a.live)
  from profiles p
  left join auth.users u on u.id = p.id
  left join private.stripe_customers c on c.user_id = p.id
  cross join app_settings a
  where p.id = p_user and a.id = 1;
$$;

-- First writer wins; always returns the id that is stored.
create function public.pay_set_customer(p_user uuid, p_stripe_customer_id text) returns text
language plpgsql security definer set search_path = public as $$
declare v_id text;
begin
  if coalesce(p_stripe_customer_id, '') = '' then raise exception 'Missing payment reference'; end if;
  if not exists (select 1 from profiles where id = p_user) then raise exception 'Account not found'; end if;
  insert into private.stripe_customers (user_id, customer_id) values (p_user, p_stripe_customer_id)
  on conflict (user_id) do nothing;
  select customer_id into v_id from private.stripe_customers where user_id = p_user;
  return v_id;
end $$;

create function public.pay_set_card(p_user uuid, p_brand text, p_last4 text, p_consent boolean default false) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_last4 is null or p_last4 !~ '^[0-9]{4}$' then raise exception 'Invalid card details'; end if;
  update profiles set card_brand = coalesce(private.clean_brand(p_brand), 'card'), card_last4 = p_last4,
    card_consent_at = case when p_consent is true then now() else card_consent_at end
  where id = p_user;
  if not found then raise exception 'Account not found'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 10. Recurring visits
-- ---------------------------------------------------------------------------
-- Unchanged from 20261130000017 in simulated mode. In stripe mode a visit is only scheduled
-- for a customer who has a card on file and agreed to later charges; everybody else is told
-- once (card_needed) and skipped. The deposit is charged by a deposit_visit task.
create or replace function public.generate_recurring_visits() returns integer
language plpgsql security definer set search_path = public as $$
declare
  tz constant text := 'America/Detroit';
  v_today date := (now() at time zone tz)::date;
  v_stripe boolean := private.payments_mode() = 'stripe';
  c record; me profiles%rowtype; b jobs%rowtype; q jsonb;
  v_cadence integer; v_last date; v_date date; v_start timestamp; w timestamptz; e timestamptz;
  v_job uuid; v_task uuid; v_payment uuid; n integer := 0;
  v_address text; v_lat double precision; v_lng double precision;
begin
  perform pg_advisory_xact_lock(784122); -- cron and the owner's button never overlap
  for c in
    select p.id from profiles p
    where p.role = 'customer' and p.subscription_status = 'active' and not p.recurring_paused
      and p.visit_weekday is not null and p.visit_window is not null and p.baseline_job_id is not null
    order by p.id
  loop
    begin
      -- Same row lock book_clean() takes: a booking in flight finishes first.
      select * into me from profiles where id = c.id for update;
      select cadence_days into v_cadence from subscription_plans where id = me.subscription_plan;
      select * into b from jobs where id = me.baseline_job_id and customer_id = me.id and status = 'completed';
      continue when me.role <> 'customer' or me.subscription_status <> 'active' or me.recurring_paused
                 or me.visit_weekday is null or me.visit_window is null
                 or v_cadence is null or b.id is null
                 or me.lat is null or me.lng is null or coalesce(btrim(me.address), '') = '';
      -- Card mode: where the visit is — and so its travel fee and whether it is in the service
      -- area — comes from the baseline clean (the address confirmed by the server at that
      -- checkout), never from the profile: profiles.address / lat / lng are the customer's to
      -- edit. Simulated mode keeps reading the profile, exactly as before this migration.
      if v_stripe then
        v_address := b.address; v_lat := b.lat; v_lng := b.lng;
      else
        v_address := me.address; v_lat := me.lat; v_lng := me.lng;
      end if;
      continue when v_lat is null or v_lng is null or coalesce(btrim(v_address), '') = '';
      continue when exists (select 1 from jobs j
                            where j.customer_id = me.id and j.booking_type = 'subscription_maintenance'
                              and j.scheduled_window > now() and j.status not in ('cancelled', 'completed'));

      select max((j.scheduled_window at time zone tz)::date) into v_last from jobs j
      where j.customer_id = me.id and j.booking_type = 'subscription_maintenance'
        and (j.status <> 'cancelled' or j.auto_generated);
      v_last := coalesce(v_last, (b.scheduled_window at time zone tz)::date);
      v_date := public.next_visit_date(v_last, v_cadence, me.visit_weekday, v_today);
      continue when v_date > v_today + 14;

      v_start := v_date + make_interval(hours => case me.visit_window
                   when 'morning' then 8 when 'midday' then 11 when 'afternoon' then 14 else 17 end);
      w := v_start at time zone tz;
      e := (v_start + interval '3 hours') at time zone tz;

      -- No window is passed to the quote: a visit nobody asked to hurry never carries a rush fee.
      q := public.compute_quote('subscription_maintenance', 'standard',
             coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms),
             coalesce(me.home_bathrooms, b.bathrooms), coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'),
             'light', v_lat, v_lng, null, me.subscription_plan);
      continue when (q ->> 'serviceable')::boolean is not true;

      -- The card itself is the Stripe customer's default payment method; a wallet payment
      -- leaves no brand / last four here, so those are not required.
      if v_stripe and (me.card_consent_at is null
                       or not exists (select 1 from private.stripe_customers where user_id = me.id)) then
        if not exists (select 1 from notifications where user_id = me.id and kind = 'card_needed') then
          perform public.notify(me.id, 'card_needed', 'Add a card for your regular cleans',
            'Your next visit is due, but we need a card on file to schedule it. Add one in the app under your account.', null);
        end if;
        continue;
      end if;

      insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
        estimated_price, estimated_duration_mins, crew_payout, credits_redeemed, address, lat, lng,
        hub_id, distance_miles, clean_subtotal, travel_fee, travel_fee_cleaner, rush, rush_fee, deposit_amount,
        sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, auto_generated,
        payments_mode, deposit_status)
      values (me.id, 'subscription_maintenance', q ->> 'tier', w, e,
        (q ->> 'total')::numeric, round((q ->> 'labor_hours')::numeric * 60), (q ->> 'crew_payout')::numeric, 0,
        v_address, v_lat, v_lng,
        nullif(q ->> 'hub_id', '')::uuid, (q ->> 'distance_miles')::numeric, (q ->> 'clean_subtotal')::numeric,
        (q ->> 'travel_fee')::numeric, (q ->> 'travel_fee_cleaner')::numeric, (q ->> 'rush')::boolean, (q ->> 'rush_fee')::numeric,
        (q ->> 'deposit')::numeric,
        coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms), coalesce(me.home_bathrooms, b.bathrooms),
        coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'), 'light',
        (q ->> 'labor_hours')::numeric, me.subscription_plan, q, true,
        case when v_stripe then 'stripe' else 'simulated' end,
        case when not v_stripe then null when private.chargeable_cents((q ->> 'deposit')::numeric) > 0 then 'due' else 'paid' end)
      returning id into v_job;

      -- Photo values are references already stored on the baseline job; they are copied as is
      -- and stay viewable through can_view_photo() because this job now references them.
      insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_photo_url)
      select v_job, r.room_name, r.sort_order, r.room_type, public.room_checkpoints(r.room_type, 'standard'),
             coalesce(r.crew_after_photo_url, r.customer_photo_url)
      from job_rooms r where r.job_id = b.id order by r.sort_order, r.id;

      if not v_stripe then
        insert into payments (job_id, customer_id, amount, kind)
        values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit');
      elsif (q ->> 'deposit')::numeric > 0 and private.chargeable_cents((q ->> 'deposit')::numeric) = 0 then
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit', 'cancelled', 'Waived (under $0.50)');
      elsif (q ->> 'deposit')::numeric > 0 then
        v_task := private.queue_task(v_job, null, me.id, 'deposit_visit', (q ->> 'deposit')::numeric, null);
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit', 'pending', private.card_label(me.id))
        returning id into v_payment;
        update payment_tasks set payment_id = v_payment where id = v_task;
      end if;
      n := n + 1;
    exception when others then
      -- One customer's bad data must not stop everybody else's visits.
      raise warning 'clearsweep: recurring visit for % skipped (%)', c.id, sqlerrm;
    end;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- 11. Owner overview: money that actually arrived, and what is still owed
-- ---------------------------------------------------------------------------
-- Every key from 20261127000008 is unchanged. Added: `collected` (succeeded deposits, balances
-- and offline payments, less refunds), `unpaid_balances` and the `unpaid` list behind it.
alter function public.owner_overview() rename to owner_overview_base;
revoke execute on function public.owner_overview_base() from public, anon, authenticated;

create function public.owner_overview() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  res := public.owner_overview_base();
  return res || jsonb_build_object(
    'payments_mode', private.payments_mode(),
    -- In a live database only card-mode jobs are real money; the demo counts its simulated rows.
    'collected', (select coalesce(sum(p.amount), 0) from payments p join jobs j on j.id = p.job_id
                  where ((p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund'))
                         or (p.status = 'refunded' and p.kind = 'refund'))
                    and (j.payments_mode = 'stripe' or not (select live from app_settings where id = 1))),
    -- Unpaid amounts whose clean was deleted (account deletion): write-off only.
    'unpaid_detached', (select coalesce(jsonb_agg(jsonb_build_object(
                          'task_id', t.id, 'kind', t.kind, 'amount', t.amount, 'status', t.status,
                          'can_write_off', t.status = 'failed', 'outcome_unknown', t.outcome_unknown, 'last_error', t.last_error, 'created_at', t.created_at)
                          order by t.created_at, t.id), '[]'::jsonb)
                        from payment_tasks t
                        where t.job_id is null and t.kind in ('balance', 'deposit_visit') and t.status in ('processing', 'failed')),
    -- Late cancellations / no-shows on plan visits whose deposit had not been collected yet:
    -- nothing was kept. Listed for 60 days so the owner can decide what to do.
    'uncollected_forfeits', (select coalesce(jsonb_agg(jsonb_build_object(
                               'job_id', p.job_id, 'customer_id', p.customer_id, 'amount', p.amount,
                               'cancelled_at', j.cancelled_at, 'cancel_reason', j.cancel_reason)
                               order by p.created_at, p.id), '[]'::jsonb)
                             from payments p join jobs j on j.id = p.job_id
                             where p.kind = 'forfeit' and p.status = 'cancelled' and j.payments_mode = 'stripe'
                               and p.created_at > now() - interval '60 days'),
    'unpaid_balances', (select coalesce(sum(t.amount), 0) from payment_tasks t join jobs j on j.id = t.job_id
                        where t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed')
                          and j.status <> 'cancelled'),
    'unpaid', (select coalesce(jsonb_agg(jsonb_build_object(
                        'job_id', t.job_id, 'customer_id', t.customer_id, 'kind', t.kind, 'amount', t.amount,
                        'status', case when t.outcome_unknown then 'checking'
                                       when t.status = 'failed' or t.schedule_step > 0 then 'failed' else 'due' end,
                        'attempts', t.attempts, 'outcome_unknown', t.outcome_unknown,
                        'next_attempt_at', case when t.status = 'queued' then t.next_attempt_at end,
                        'last_error', t.last_error) order by t.created_at, t.id), '[]'::jsonb)
               from payment_tasks t join jobs j on j.id = t.job_id
               where t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed')
                 and j.status <> 'cancelled'));
end $$;

-- ---------------------------------------------------------------------------
-- 12. Demo reset, go-live, schedule
-- ---------------------------------------------------------------------------
-- Both keep their bodies (20261130000017 / 20261130000018) under a *_base name and gain the
-- payment clean-up. The demo is always simulated: stripe mode needs a live database, and
-- reset_demo() refuses to run in one.
alter function public.reset_demo() rename to reset_demo_base;
revoke execute on function public.reset_demo_base() from public, anon, authenticated;

create function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
begin
  -- Before the jobs go, so nothing of the demo's is "kept as owed" by release_job_money().
  -- (If the caller is not allowed, reset_demo_base() raises and this is rolled back with it.)
  delete from payment_tasks where customer_id = any (demo_ids);
  perform public.reset_demo_base(); -- refuses unless demo account + not live
  delete from payment_tasks where customer_id = any (demo_ids);
  delete from checkout_sessions where customer_id = any (demo_ids);
  delete from private.stripe_customers where user_id = any (demo_ids);
  update profiles set card_brand = null, card_last4 = null, card_consent_at = null
  where id = any (demo_ids) and (card_brand is not null or card_last4 is not null or card_consent_at is not null);
end $$;

alter function public.go_live(text) rename to go_live_base;
revoke execute on function public.go_live_base(text) from public, anon, authenticated;

-- Nothing from the demo era reaches Stripe: sessions, tasks, webhook ids, customers and cards
-- recorded before the switch are removed, and payments stay simulated until
-- private.set_payments_mode('stripe') is run. Running go_live() again on a live database
-- removes nothing.
create function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare v_was_live boolean;
begin
  perform pg_advisory_xact_lock(784121); -- the lock go_live_base() takes
  select live into v_was_live from app_settings where id = 1;
  perform public.go_live_base(p_owner_email);
  if v_was_live is not true then
    delete from payment_tasks where true;
    delete from checkout_sessions where true;
    delete from stripe_events where true;
    delete from private.stripe_customers where true;
    update profiles set card_brand = null, card_last4 = null, card_consent_at = null
    where card_brand is not null or card_last4 is not null or card_consent_at is not null;
  end if;
end $$;

-- SQL editor only. Stripe's test mode and live mode are separate worlds: a customer id, a saved
-- card or a PaymentIntent made with test keys does not exist for the live keys. Run this
-- after the last test and before the live keys go in. It forgets every stored Stripe customer
-- id, card brand / last four / consent, and every checkout session that is not booked.
-- If card payments are recorded that still matter (a succeeded or pending Stripe payment that
-- was not refunded, or a payment task still waiting), it refuses unless called with
-- 'CLEAR TEST DATA' — and then also cancels those waiting tasks, because the intents they
-- point at cannot be charged or refunded with the new keys.
create function private.clear_stripe_state(p_confirm text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_payments integer; v_tasks integer; v_paid integer; n_customers integer; n_cards integer; n_sessions integer; n_cancelled integer := 0;
begin
  perform pg_advisory_xact_lock(784121);
  select count(*) into v_payments from payments p
  where p.stripe_payment_intent_id is not null and p.status in ('succeeded', 'pending')
    and not exists (select 1 from payments r where r.job_id = p.job_id and r.kind = 'refund' and r.status = 'refunded');
  select count(*) into v_tasks from payment_tasks where status in ('queued', 'processing', 'failed');
  -- A checkout that was paid and not booked yet holds a customer's money too.
  select count(*) into v_paid from checkout_sessions where status = 'paid';
  if (v_payments > 0 or v_tasks > 0 or v_paid > 0) and p_confirm is distinct from 'CLEAR TEST DATA' then
    raise exception 'There are % card payment(s), % waiting payment task(s) and % paid checkout(s) not yet booked on record. If they are all test-mode data, run private.clear_stripe_state(''CLEAR TEST DATA'').', v_payments, v_tasks, v_paid;
  end if;
  if v_tasks > 0 then
    update payments set status = 'cancelled', failure_message = 'Cleared with test-mode data', updated_at = now()
    where status in ('pending', 'failed')
      and id in (select payment_id from payment_tasks where status in ('queued', 'processing', 'failed'));
    update payment_tasks set status = 'cancelled', outcome_unknown = false, last_error = 'Cleared with test-mode data', updated_at = now()
    where status in ('queued', 'processing', 'failed');
    get diagnostics n_cancelled = row_count;
    update jobs set balance_status = case when balance_status in ('due', 'failed', 'checking') then null else balance_status end,
                    deposit_status = case when deposit_status in ('due', 'failed', 'checking') then null else deposit_status end
    where balance_status in ('due', 'failed', 'checking') or deposit_status in ('due', 'failed', 'checking');
  end if;
  delete from private.stripe_customers where true;
  get diagnostics n_customers = row_count;
  update profiles set card_brand = null, card_last4 = null, card_consent_at = null
  where card_brand is not null or card_last4 is not null or card_consent_at is not null;
  get diagnostics n_cards = row_count;
  delete from checkout_sessions where status <> 'booked';
  get diagnostics n_sessions = row_count;
  delete from stripe_events where true;
  return jsonb_build_object('stripe_customers', n_customers, 'cards', n_cards, 'checkout_sessions', n_sessions,
                            'tasks_cancelled', n_cancelled);
end $$;

do $$
begin
  if to_regclass('cron.job') is not null and to_regprocedure('cron.unschedule(bigint)') is not null then
    execute 'select cron.unschedule(jobid) from cron.job where jobname = $1' using 'clearsweep-payments-flush';
  end if;
end $$;
select cron.schedule('clearsweep-payments-flush', '*/5 * * * *', 'select private.flush_payments()');

-- ---------------------------------------------------------------------------
-- 13. Function privileges
-- ---------------------------------------------------------------------------
-- Functions in public were created closed (default privileges + clearsweep_lock_new_function).
-- Schema private has neither, so close it explicitly.
revoke all on all functions in schema private from public, anon, authenticated;

-- The app (signed-in users):
grant execute on function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) to authenticated;
grant execute on function public.owner_overview() to authenticated;
grant execute on function public.reset_demo() to authenticated; -- refuses unless demo account + not live
grant execute on function public.owner_retry_payment(uuid) to authenticated;
grant execute on function public.owner_mark_paid_offline(uuid, text) to authenticated;
grant execute on function public.owner_resolve_unknown_payment(uuid, boolean, text) to authenticated;
grant execute on function public.owner_write_off_payment(uuid) to authenticated;
grant execute on function public.owner_payment_notes(uuid) to authenticated;
grant execute on function public.crew_can_view_payments(uuid) to authenticated; -- payments policy runs as the caller

-- The server routes (service role only; never anon or authenticated):
revoke execute on function
  public.pay_prepare_checkout(uuid, uuid, jsonb),
  public.pay_checkout(uuid, uuid),
  public.pay_attach_checkout_intent(uuid, uuid, text, text),
  public.pay_mark_checkout_paid(uuid, text, integer, text, text),
  public.pay_finalize_checkout(uuid, text, integer, text, text),
  public.pay_claim_payment_tasks(integer),
  public.pay_complete_payment_task(uuid, boolean, text, text, boolean),
  public.pay_queue_balance_retry(uuid, uuid),
  public.pay_record_stripe_event(text, text),
  public.pay_forget_stripe_event(text),
  public.pay_payment_by_intent(text),
  public.pay_mark_intent_result(text, boolean, text),
  public.pay_customer(uuid),
  public.pay_set_customer(uuid, text),
  public.pay_set_card(uuid, text, text, boolean)
  from public, anon, authenticated;
grant execute on function
  public.pay_prepare_checkout(uuid, uuid, jsonb),
  public.pay_checkout(uuid, uuid),
  public.pay_attach_checkout_intent(uuid, uuid, text, text),
  public.pay_mark_checkout_paid(uuid, text, integer, text, text),
  public.pay_finalize_checkout(uuid, text, integer, text, text),
  public.pay_claim_payment_tasks(integer),
  public.pay_complete_payment_task(uuid, boolean, text, text, boolean),
  public.pay_queue_balance_retry(uuid, uuid),
  public.pay_record_stripe_event(text, text),
  public.pay_forget_stripe_event(text),
  public.pay_payment_by_intent(text),
  public.pay_mark_intent_result(text, boolean, text),
  public.pay_customer(uuid),
  public.pay_set_customer(uuid, text),
  public.pay_set_card(uuid, text, text, boolean)
  to service_role;
-- No API role: confirm_clean_checked, owner_overview_base, reset_demo_base, go_live_base,
-- jobs_cancel_payment_tasks, jobs_release_money, profiles_release_money, everything in `private` (set_payments_mode, set_payments_config, …).

select public.lock_demo_accounts() as demo_accounts_locked;
