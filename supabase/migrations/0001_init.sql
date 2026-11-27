-- ClearSweep v0.1.0 — initial schema
-- Two-sided transparent cleaning marketplace (demo mode)

create extension if not exists pgcrypto with schema extensions;

-- =========================================================
-- Tables
-- =========================================================

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  role text not null default 'customer' check (role in ('customer', 'crew')),
  full_name text not null default '',
  address text,
  lat double precision,
  lng double precision,
  clean_credits integer not null default 0,
  subscription_status text not null default 'none' check (subscription_status in ('none', 'active')),
  baseline_job_id uuid,
  crew_radius_miles integer not null default 25,
  created_at timestamptz not null default now()
);

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles (id) on delete cascade,
  crew_id uuid references public.profiles (id) on delete set null,
  status text not null default 'open'
    check (status in ('open', 'accepted', 'in_progress', 'scope_adjustment_pending', 'completed')),
  booking_type text not null
    check (booking_type in ('pay_per_clean', 'subscription_deep_baseline', 'subscription_maintenance')),
  service_tier text not null check (service_tier in ('standard', 'deep', 'move_out')),
  scheduled_window timestamptz not null,
  scheduled_end timestamptz,
  estimated_price numeric(10, 2) not null default 0,
  estimated_duration_mins integer not null default 0,
  crew_payout numeric(10, 2) not null default 0,
  credits_redeemed integer not null default 0,
  layout_notes text,
  address text not null,
  lat double precision,
  lng double precision,
  accepted_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles
  add constraint profiles_baseline_job_fk
  foreign key (baseline_job_id) references public.jobs (id) on delete set null;

create table public.job_rooms (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  room_name text not null,
  sort_order integer not null default 0,
  customer_note text,
  customer_photo_url text,
  crew_before_photo_url text,
  crew_after_photo_url text,
  is_completed boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.scope_adjustments (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  proposed_price numeric(10, 2) not null,
  proposed_duration_mins integer not null,
  reason text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  prev_status text not null,
  created_at timestamptz not null default now(),
  responded_at timestamptz
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  content text not null check (char_length(content) between 1 and 2000),
  created_at timestamptz not null default now()
);

-- Simulated (test-mode) payment ledger / receipts
create table public.payments (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  customer_id uuid not null references public.profiles (id) on delete cascade,
  amount numeric(10, 2) not null,
  kind text not null check (kind in ('authorization', 'adjustment', 'capture')),
  method_label text not null default 'Test Visa •••• 4242',
  created_at timestamptz not null default now()
);

create index jobs_customer_idx on public.jobs (customer_id);
create index jobs_crew_idx on public.jobs (crew_id);
create index jobs_status_idx on public.jobs (status);
create index job_rooms_job_idx on public.job_rooms (job_id, sort_order);
create index scope_adj_job_idx on public.scope_adjustments (job_id);
create index messages_job_idx on public.messages (job_id, created_at);
create index payments_job_idx on public.payments (job_id);

-- =========================================================
-- Helpers
-- =========================================================

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

create trigger jobs_touch before update on public.jobs
for each row execute function public.touch_updated_at();

create or replace function public.is_crew() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'crew');
$$;

create or replace function public.can_view_job(p_job_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from jobs j
    where j.id = p_job_id
      and (j.customer_id = auth.uid()
           or j.crew_id = auth.uid()
           or (j.status = 'open' and public.is_crew()))
  );
$$;

create or replace function public.is_job_participant(p_job_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from jobs j
    where j.id = p_job_id and (j.customer_id = auth.uid() or j.crew_id = auth.uid())
  );
$$;

-- Pricing: base + per-room by tier; maintenance subscription 20% off.
-- Mirrored in src/lib/pricing.ts — keep both in sync.
create or replace function public.calc_estimate(
  p_tier text, p_rooms integer, p_booking_type text,
  out price numeric, out mins integer
) language plpgsql immutable as $$
declare base numeric; per_room numeric; base_m int; per_room_m int;
begin
  case p_tier
    when 'standard' then base := 60;  per_room := 25; base_m := 30; per_room_m := 30;
    when 'deep'     then base := 120; per_room := 45; base_m := 60; per_room_m := 50;
    when 'move_out' then base := 150; per_room := 55; base_m := 60; per_room_m := 60;
    else raise exception 'unknown tier %', p_tier;
  end case;
  price := base + per_room * greatest(p_rooms, 1);
  mins := base_m + per_room_m * greatest(p_rooms, 1);
  if p_booking_type = 'subscription_maintenance' then
    price := round(price * 0.8, 2);
  end if;
end $$;

-- Auto-create profile on signup
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, role, full_name)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'role', 'customer'),
    coalesce(new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1))
  )
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
for each row execute function public.handle_new_user();

-- =========================================================
-- Row Level Security
-- =========================================================

alter table public.profiles enable row level security;
alter table public.jobs enable row level security;
alter table public.job_rooms enable row level security;
alter table public.scope_adjustments enable row level security;
alter table public.messages enable row level security;
alter table public.payments enable row level security;

create policy profiles_read on public.profiles for select to authenticated using (true);
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
revoke update on public.profiles from authenticated, anon;
grant update (full_name, address, lat, lng, crew_radius_miles) on public.profiles to authenticated;

create policy jobs_read on public.jobs for select to authenticated
  using (customer_id = auth.uid() or crew_id = auth.uid() or (status = 'open' and public.is_crew()));

create policy rooms_read on public.job_rooms for select to authenticated
  using (public.can_view_job(job_id));

create policy scope_read on public.scope_adjustments for select to authenticated
  using (public.is_job_participant(job_id));

create policy messages_read on public.messages for select to authenticated
  using (public.is_job_participant(job_id));
create policy messages_insert on public.messages for insert to authenticated
  with check (sender_id = auth.uid() and public.is_job_participant(job_id));

create policy payments_read on public.payments for select to authenticated
  using (customer_id = auth.uid() or public.is_job_participant(job_id));

-- All job / room / scope / payment writes go through the RPCs below.

-- =========================================================
-- RPCs (business logic)
-- =========================================================

-- p_rooms: [{ "room_name": "Kitchen", "customer_note": "...", "customer_photo_url": "..." }, ...]
create or replace function public.book_job(
  p_booking_type text,
  p_service_tier text,
  p_address text,
  p_lat double precision,
  p_lng double precision,
  p_scheduled_window timestamptz,
  p_scheduled_end timestamptz,
  p_layout_notes text,
  p_rooms jsonb,
  p_redeem_credits boolean default false,
  p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  me profiles%rowtype;
  v_tier text := p_service_tier;
  v_rooms int := coalesce(jsonb_array_length(p_rooms), 0);
  v_price numeric; v_mins int;
  v_redeemed int := 0;
  v_job uuid;
  r jsonb; i int := 0;
begin
  select * into me from profiles where id = auth.uid();
  if me.id is null or me.role <> 'customer' then raise exception 'Only customers can book'; end if;
  if v_rooms = 0 then raise exception 'Add at least one room'; end if;
  if p_booking_type not in ('pay_per_clean','subscription_deep_baseline','subscription_maintenance') then
    raise exception 'Invalid booking type';
  end if;

  if p_booking_type = 'subscription_deep_baseline' then
    v_tier := 'deep';
  elsif p_booking_type = 'subscription_maintenance' then
    if me.baseline_job_id is null or me.subscription_status <> 'active' then
      raise exception 'Book your baseline Deep Clean first';
    end if;
    v_tier := 'standard';
  end if;

  select price, mins into v_price, v_mins from calc_estimate(v_tier, v_rooms, p_booking_type);

  if p_redeem_credits then
    if p_booking_type <> 'pay_per_clean' or v_tier <> 'deep' then
      raise exception 'Credits redeem for a pay-per-clean Deep Clean only';
    end if;
    if me.clean_credits < 5 then raise exception 'You need 5 Clean Credits'; end if;
    v_redeemed := 5;
    v_price := 0;
    update profiles set clean_credits = clean_credits - 5 where id = me.id;
  end if;

  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
                    estimated_price, estimated_duration_mins, crew_payout, credits_redeemed,
                    layout_notes, address, lat, lng)
  values (me.id, p_booking_type, v_tier, p_scheduled_window, p_scheduled_end,
          v_price, v_mins,
          case when v_redeemed > 0 then round((select price from calc_estimate(v_tier, v_rooms, 'pay_per_clean')) * 0.75, 2)
               else round(v_price * 0.75, 2) end,
          v_redeemed, p_layout_notes, p_address, p_lat, p_lng)
  returning id into v_job;

  for r in select * from jsonb_array_elements(p_rooms) loop
    insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url)
    values (v_job, coalesce(nullif(r ->> 'room_name', ''), 'Room'), i, r ->> 'customer_note', r ->> 'customer_photo_url');
    i := i + 1;
  end loop;

  insert into payments (job_id, customer_id, amount, kind, method_label)
  values (v_job, me.id, v_price, 'authorization', 'Test Visa •••• ' || coalesce(nullif(p_card_last4, ''), '4242'));

  -- keep the customer's address handy for next time
  update profiles set address = coalesce(address, p_address), lat = coalesce(lat, p_lat), lng = coalesce(lng, p_lng)
  where id = me.id;

  return v_job;
end $$;

create or replace function public.accept_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_crew() then raise exception 'Only crews can accept jobs'; end if;
  update jobs set status = 'accepted', crew_id = auth.uid(), accepted_at = now()
  where id = p_job_id and status = 'open';
  if not found then raise exception 'This job was already taken'; end if;
end $$;

create or replace function public.start_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update jobs set status = 'in_progress', started_at = now()
  where id = p_job_id and crew_id = auth.uid() and status = 'accepted';
  if not found then raise exception 'Job cannot be started'; end if;
end $$;

-- Crew updates a room's photos / completion. Pass null to leave a field unchanged.
create or replace function public.crew_update_room(
  p_room_id uuid,
  p_before_url text default null,
  p_after_url text default null,
  p_completed boolean default null
) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype;
begin
  select * into v_room from job_rooms where id = p_room_id;
  select * into v_job from jobs where id = v_room.job_id;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'scope_adjustment_pending') then
    raise exception 'Start the job before uploading photos';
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

create or replace function public.request_scope_adjustment(
  p_job_id uuid, p_price numeric, p_mins integer, p_reason text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_id uuid;
begin
  select * into v_job from jobs where id = p_job_id;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('accepted', 'in_progress') then raise exception 'Cannot adjust scope now'; end if;
  if p_price <= 0 or p_mins <= 0 or coalesce(trim(p_reason), '') = '' then
    raise exception 'Enter a price, time and reason';
  end if;
  insert into scope_adjustments (job_id, proposed_price, proposed_duration_mins, reason, prev_status)
  values (p_job_id, p_price, p_mins, p_reason, v_job.status) returning id into v_id;
  update jobs set status = 'scope_adjustment_pending' where id = p_job_id;
  return v_id;
end $$;

create or replace function public.respond_scope_adjustment(p_adjustment_id uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_adj scope_adjustments%rowtype; v_job jobs%rowtype;
begin
  select * into v_adj from scope_adjustments where id = p_adjustment_id;
  select * into v_job from jobs where id = v_adj.job_id;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_adj.status <> 'pending' then raise exception 'Already answered'; end if;

  update scope_adjustments
    set status = case when p_approve then 'approved' else 'rejected' end, responded_at = now()
  where id = v_adj.id;

  if p_approve then
    insert into payments (job_id, customer_id, amount, kind)
    values (v_job.id, v_job.customer_id, v_adj.proposed_price - v_job.estimated_price, 'adjustment');
    update jobs set
      estimated_price = v_adj.proposed_price,
      estimated_duration_mins = v_adj.proposed_duration_mins,
      crew_payout = round(v_adj.proposed_price * 0.75, 2),
      status = v_adj.prev_status
    where id = v_job.id;
  else
    update jobs set status = v_adj.prev_status where id = v_job.id;
  end if;
end $$;

-- Returns a payout summary for the crew.
create or replace function public.complete_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_missing int; v_credit int := 0;
begin
  select * into v_job from jobs where id = p_job_id;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status <> 'in_progress' then raise exception 'Job is not in progress'; end if;
  select count(*) into v_missing from job_rooms where job_id = p_job_id and crew_after_photo_url is null;
  if v_missing > 0 then raise exception '% room(s) still need an After photo', v_missing; end if;

  update job_rooms set is_completed = true where job_id = p_job_id;
  update jobs set status = 'completed', completed_at = now() where id = p_job_id;

  insert into payments (job_id, customer_id, amount, kind)
  values (p_job_id, v_job.customer_id, v_job.estimated_price, 'capture');

  if v_job.booking_type = 'pay_per_clean' and v_job.credits_redeemed = 0 then
    update profiles set clean_credits = clean_credits + 1 where id = v_job.customer_id;
    v_credit := 1;
  elsif v_job.booking_type = 'subscription_deep_baseline' then
    update profiles set baseline_job_id = p_job_id, subscription_status = 'active' where id = v_job.customer_id;
  end if;

  return jsonb_build_object(
    'job_id', p_job_id,
    'payout', v_job.crew_payout,
    'price', v_job.estimated_price,
    'duration_mins', extract(epoch from (now() - coalesce(v_job.started_at, now()))) / 60,
    'credit_awarded', v_credit,
    'baseline_locked', v_job.booking_type = 'subscription_deep_baseline'
  );
end $$;

revoke execute on function public.calc_estimate(text, integer, text) from public;
grant execute on function public.calc_estimate(text, integer, text) to authenticated;

-- =========================================================
-- Realtime
-- =========================================================
alter publication supabase_realtime add table public.jobs, public.job_rooms, public.scope_adjustments, public.messages, public.profiles;

-- =========================================================
-- Storage: public bucket for job photos (demo)
-- =========================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('job-photos', 'job-photos', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy job_photos_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'job-photos' and (storage.foldername(name))[1] = auth.uid()::text);
