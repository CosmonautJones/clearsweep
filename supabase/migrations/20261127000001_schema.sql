-- ClearSweep v0.1.0 — schema: tables, indexes, RLS policies, helper functions, triggers, realtime, job-photos bucket

create extension if not exists pgcrypto with schema extensions;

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
create index profiles_baseline_idx on public.profiles (baseline_job_id);
create index messages_sender_idx on public.messages (sender_id);
create index payments_customer_idx on public.payments (customer_id);

create or replace function public.touch_updated_at() returns trigger
language plpgsql set search_path = public as $$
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

create or replace function public.calc_estimate(
  p_tier text, p_rooms integer, p_booking_type text,
  out price numeric, out mins integer
) language plpgsql immutable set search_path = public as $$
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

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, role, full_name)
  values (
    new.id,
    case when new.raw_user_meta_data ->> 'role' = 'crew' then 'crew' else 'customer' end,
    coalesce(new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1), '')
  )
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
for each row execute function public.handle_new_user();

alter table public.profiles enable row level security;
alter table public.jobs enable row level security;
alter table public.job_rooms enable row level security;
alter table public.scope_adjustments enable row level security;
alter table public.messages enable row level security;
alter table public.payments enable row level security;

create policy profiles_read on public.profiles for select to authenticated using (true);
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));
revoke update on public.profiles from authenticated, anon;
grant update (full_name, address, lat, lng, crew_radius_miles) on public.profiles to authenticated;

create policy jobs_read on public.jobs for select to authenticated
  using (customer_id = (select auth.uid()) or crew_id = (select auth.uid()) or (status = 'open' and public.is_crew()));

create policy rooms_read on public.job_rooms for select to authenticated
  using (public.can_view_job(job_id));

create policy scope_read on public.scope_adjustments for select to authenticated
  using (public.is_job_participant(job_id));

create policy messages_read on public.messages for select to authenticated
  using (public.is_job_participant(job_id));
create policy messages_insert on public.messages for insert to authenticated
  with check (sender_id = (select auth.uid()) and public.is_job_participant(job_id));

create policy payments_read on public.payments for select to authenticated
  using (customer_id = (select auth.uid()) or public.is_job_participant(job_id));

alter publication supabase_realtime add table public.jobs, public.job_rooms, public.scope_adjustments, public.messages, public.profiles;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('job-photos', 'job-photos', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy job_photos_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'job-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
