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
