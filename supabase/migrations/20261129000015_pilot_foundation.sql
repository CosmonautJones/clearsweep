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
