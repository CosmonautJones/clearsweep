-- ClearSweep v0.2.0 — v0.2 schema: rate card, hubs, subscription plans, owner role, job pricing/review columns, job_photos, RLS

-- ClearSweep v0.2 — BrightClean business model: rate card, hubs, plans, owner role,
-- property-based pricing, deposits, cancellation, rush, checkpoints, walk-through review.

alter table public.profiles drop constraint profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('customer', 'crew', 'owner'));
alter table public.profiles
  add column subscription_plan text,
  add column home_sqft integer,
  add column home_bedrooms integer,
  add column home_bathrooms numeric(3, 1),
  add column home_flooring text[] not null default '{}',
  add column online boolean not null default true;
comment on column public.profiles.clean_credits is 'Deep-clean credits (included with subscription plans)';

create table public.rate_card (
  id integer primary key default 1 check (id = 1),
  deep_base numeric(10,2) not null default 450,
  base_sqft integer not null default 1200,
  base_bedrooms integer not null default 3,
  base_bathrooms integer not null default 2,
  per_100_sqft numeric(10,2) not null default 25,
  extra_bedroom numeric(10,2) not null default 40,
  extra_bathroom numeric(10,2) not null default 50,
  flooring_pct jsonb not null default '{"hardwood":0,"vinyl":0,"carpet":0.10,"tile":0.10,"stone":0.15}',
  condition_mult jsonb not null default '{"light":1.0,"moderate":1.15,"heavy":1.35}',
  move_out_mult numeric(5,3) not null default 1.25,
  maintenance_ratio numeric(5,3) not null default 0.45,
  sqft_per_labor_hour integer not null default 300,
  travel_free_miles numeric(6,2) not null default 10,
  travel_per_mile numeric(10,2) not null default 2,
  travel_cleaner_share numeric(5,3) not null default 0.60,
  deposit_pct numeric(5,3) not null default 0.50,
  cancel_free_hours integer not null default 48,
  rush_hours integer not null default 24,
  rush_pct numeric(5,3) not null default 0.25,
  cleaner_pay_pct numeric(5,3) not null default 0.75,
  auto_approve_hours integer not null default 24,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);
insert into public.rate_card (id) values (1);

create table public.hubs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  operator text not null,
  address text not null,
  lat double precision not null,
  lng double precision not null,
  free_radius_miles numeric(6,2),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.subscription_plans (
  id text primary key,
  label text not null,
  cadence text not null,
  visits_per_month numeric(4,2) not null,
  maintenance_discount numeric(5,3) not null,
  deep_credits_per_year integer not null,
  rush_discount numeric(5,3) not null default 0,
  perks text[] not null default '{}',
  sort integer not null default 0
);
insert into public.subscription_plans values
  ('essential', 'Essential', 'Monthly', 1, 0.10, 1, 0, array['Monthly maintenance clean','1 deep-clean credit / year','Baseline photo comparisons'], 1),
  ('plus', 'Plus', 'Every 2 weeks', 2, 0.15, 2, 0.5, array['Bi-weekly maintenance','2 deep-clean credits / year','50% off emergency cleans'], 2),
  ('premium', 'Premium', 'Weekly', 4, 0.20, 4, 1, array['Weekly maintenance','4 deep-clean credits / year','Free emergency cleans','Priority crew'], 3);

alter table public.jobs drop constraint jobs_booking_type_check;
alter table public.jobs drop constraint jobs_status_check;
update public.jobs set booking_type = case booking_type
  when 'subscription_deep_baseline' then 'baseline_deep'
  when 'pay_per_clean' then 'one_time' else booking_type end
where booking_type in ('subscription_deep_baseline', 'pay_per_clean');
alter table public.jobs add constraint jobs_booking_type_check
  check (booking_type in ('baseline_deep', 'one_time', 'subscription_maintenance', 'credit_deep'));
alter table public.jobs add constraint jobs_status_check
  check (status in ('open', 'accepted', 'in_progress', 'scope_adjustment_pending', 'pending_review', 'touch_up', 'completed', 'cancelled'));
alter table public.jobs
  add column hub_id uuid references public.hubs (id) on delete set null,
  add column distance_miles numeric(7,2),
  add column clean_subtotal numeric(10,2) not null default 0,
  add column travel_fee numeric(10,2) not null default 0,
  add column travel_fee_cleaner numeric(10,2) not null default 0,
  add column rush boolean not null default false,
  add column rush_fee numeric(10,2) not null default 0,
  add column deposit_amount numeric(10,2) not null default 0,
  add column sqft integer,
  add column bedrooms integer,
  add column bathrooms numeric(3,1),
  add column flooring text[] not null default '{}',
  add column condition text check (condition in ('light', 'moderate', 'heavy')),
  add column labor_hours numeric(5,1),
  add column plan_id text references public.subscription_plans (id),
  add column quote jsonb,
  add column cancelled_at timestamptz,
  add column cancel_reason text,
  add column submitted_at timestamptz,
  add column approved_at timestamptz,
  add column auto_approve_at timestamptz;
create index jobs_hub_idx on public.jobs (hub_id);
create index jobs_plan_idx on public.jobs (plan_id);

alter table public.job_rooms
  add column room_type text not null default 'other' check (room_type in ('kitchen','bathroom','bedroom','living','other')),
  add column checkpoints jsonb not null default '[]',
  add column flagged boolean not null default false,
  add column flag_note text;

create table public.job_photos (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  room_id uuid not null references public.job_rooms (id) on delete cascade,
  stage text not null check (stage in ('customer', 'before', 'after')),
  checkpoint text,
  url text not null,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
create index job_photos_room_idx on public.job_photos (room_id, stage);
create index job_photos_job_idx on public.job_photos (job_id);
create index job_photos_creator_idx on public.job_photos (created_by);

alter table public.payments drop constraint payments_kind_check;
alter table public.payments add constraint payments_kind_check
  check (kind in ('authorization', 'deposit', 'adjustment', 'balance', 'capture', 'refund', 'forfeit'));

create or replace function public.is_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'owner');
$$;
grant execute on function public.is_owner() to authenticated;

create or replace function public.can_view_job(p_job_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from jobs j
    where j.id = p_job_id
      and (j.customer_id = auth.uid()
           or j.crew_id = auth.uid()
           or (j.status = 'open' and public.is_crew())
           or public.is_owner())
  );
$$;

drop policy jobs_read on public.jobs;
create policy jobs_read on public.jobs for select to authenticated
  using (customer_id = (select auth.uid()) or crew_id = (select auth.uid())
         or (status = 'open' and public.is_crew()) or public.is_owner());

drop policy payments_read on public.payments;
create policy payments_read on public.payments for select to authenticated
  using (customer_id = (select auth.uid()) or public.is_job_participant(job_id) or public.is_owner());

alter table public.rate_card enable row level security;
alter table public.hubs enable row level security;
alter table public.subscription_plans enable row level security;
alter table public.job_photos enable row level security;
create policy rate_card_read on public.rate_card for select to authenticated using (true);
create policy hubs_read on public.hubs for select to authenticated using (true);
create policy plans_read on public.subscription_plans for select to authenticated using (true);
create policy job_photos_read on public.job_photos for select to authenticated using (public.can_view_job(job_id));

grant update (full_name, address, lat, lng, crew_radius_miles, home_sqft, home_bedrooms, home_bathrooms, home_flooring, online)
  on public.profiles to authenticated;

alter publication supabase_realtime add table public.job_photos, public.rate_card, public.hubs;
