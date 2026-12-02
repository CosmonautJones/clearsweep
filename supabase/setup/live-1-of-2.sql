-- ClearSweep live database, part 1 of 2 (migrations 01-14). Paste into the SQL editor and Run.
-- ===== 20261127000001_schema.sql =====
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

-- ===== 20261127000002_rpcs.sql =====
-- ClearSweep v0.1.0 — RPCs: booking, accept/start, room photos, scope adjustments, completion, grants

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
  v_price numeric; v_mins int; v_full numeric;
  v_redeemed int := 0;
  v_job uuid;
  r jsonb; i int := 0;
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null or me.role <> 'customer' then raise exception 'Only customers can book'; end if;
  if v_rooms = 0 then raise exception 'Add at least one room'; end if;
  if v_rooms > 20 then raise exception 'Too many rooms'; end if;
  if p_booking_type not in ('pay_per_clean','subscription_deep_baseline','subscription_maintenance') then
    raise exception 'Invalid booking type';
  end if;
  if coalesce(trim(p_address), '') = '' then raise exception 'Enter an address'; end if;

  if p_booking_type = 'subscription_deep_baseline' then
    v_tier := 'deep';
  elsif p_booking_type = 'subscription_maintenance' then
    if me.baseline_job_id is null or me.subscription_status <> 'active' then
      raise exception 'Book your baseline Deep Clean first';
    end if;
    v_tier := 'standard';
  end if;

  select price, mins into v_price, v_mins from calc_estimate(v_tier, v_rooms, p_booking_type);
  v_full := v_price;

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
          v_price, v_mins, round(v_full * 0.75, 2), v_redeemed,
          p_layout_notes, p_address, p_lat, p_lng)
  returning id into v_job;

  for r in select * from jsonb_array_elements(p_rooms) loop
    insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url)
    values (v_job, coalesce(nullif(trim(r ->> 'room_name'), ''), 'Room'), i, r ->> 'customer_note', r ->> 'customer_photo_url');
    i := i + 1;
  end loop;

  insert into payments (job_id, customer_id, amount, kind, method_label)
  values (v_job, me.id, v_price, 'authorization', 'Test Visa •••• ' || coalesce(nullif(right(p_card_last4, 4), ''), '4242'));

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
  if not found then raise exception 'Job cannot be started right now'; end if;
end $$;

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
  if v_room.id is null then raise exception 'Room not found'; end if;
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
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('accepted', 'in_progress') then raise exception 'A scope change is already pending or the job is closed'; end if;
  if p_price is null or p_price <= 0 or p_mins is null or p_mins <= 0 or coalesce(trim(p_reason), '') = '' then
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
  select * into v_adj from scope_adjustments where id = p_adjustment_id for update;
  if v_adj.id is null then raise exception 'Adjustment not found'; end if;
  select * into v_job from jobs where id = v_adj.job_id for update;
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

create or replace function public.complete_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_missing int; v_credit int := 0;
begin
  select * into v_job from jobs where id = p_job_id for update;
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
    'duration_mins', round(extract(epoch from (now() - coalesce(v_job.started_at, now()))) / 60),
    'credit_awarded', v_credit,
    'baseline_locked', v_job.booking_type = 'subscription_deep_baseline'
  );
end $$;

revoke execute on all functions in schema public from anon, public;
grant execute on function public.book_job(text,text,text,double precision,double precision,timestamptz,timestamptz,text,jsonb,boolean,text) to authenticated;
grant execute on function public.accept_job(uuid) to authenticated;
grant execute on function public.start_job(uuid) to authenticated;
grant execute on function public.crew_update_room(uuid,text,text,boolean) to authenticated;
grant execute on function public.request_scope_adjustment(uuid,numeric,integer,text) to authenticated;
grant execute on function public.respond_scope_adjustment(uuid,boolean) to authenticated;
grant execute on function public.complete_job(uuid) to authenticated;
grant execute on function public.calc_estimate(text,integer,text) to authenticated;
grant execute on function public.is_crew() to authenticated;
grant execute on function public.can_view_job(uuid) to authenticated;
grant execute on function public.is_job_participant(uuid) to authenticated;

-- ===== 20261127000003_demo_users_and_seed.sql =====
-- ClearSweep v0.1.0 — demo users (password clearsweep-demo), reset_demo() and initial seed

do $$
declare
  u record;
begin
  for u in
    select * from (values
      ('11111111-1111-4111-8111-111111111111'::uuid, 'customer@clearsweep.demo', 'customer', 'Alex Rivera'),
      ('22222222-2222-4222-8222-222222222222'::uuid, 'crew@clearsweep.demo', 'crew', 'Jordan Lee · Sparkle Squad'),
      ('33333333-3333-4333-8333-333333333333'::uuid, 'maria@clearsweep.demo', 'customer', 'Maria Chen'),
      ('44444444-4444-4444-8444-444444444444'::uuid, 'dev@clearsweep.demo', 'customer', 'Dev Patel')
    ) as t(id, email, role, full_name)
  loop
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, email_change, email_change_token_new, recovery_token)
    values ('00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated', u.email,
      extensions.crypt('clearsweep-demo', extensions.gen_salt('bf')), now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('role', u.role, 'full_name', u.full_name),
      now(), now(), '', '', '', '')
    on conflict (id) do nothing;

    insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), u.id, u.id::text,
      jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
      'email', now(), now(), now())
    on conflict do nothing;
  end loop;
end $$;

create or replace function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  j_base uuid := gen_random_uuid();
  j_active uuid := gen_random_uuid();
  j_open1 uuid := gen_random_uuid();
  j_open2 uuid := gen_random_uuid();
  p text := '/demo/rooms/';
begin
  update profiles set baseline_job_id = null;
  delete from jobs where true;

  update profiles set full_name = 'Alex Rivera', address = '215 N Huron St, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    clean_credits = 2, subscription_status = 'active' where id = c_alex;
  update profiles set full_name = 'Jordan Lee · Sparkle Squad', address = 'Depot Town, Ypsilanti, MI', lat = 42.2462, lng = -83.6066,
    crew_radius_miles = 25 where id = c_crew;
  update profiles set full_name = 'Maria Chen', address = '1020 Packard St, Ann Arbor, MI', lat = 42.2689, lng = -83.7362,
    clean_credits = 1 where id = c_maria;
  update profiles set full_name = 'Dev Patel', address = '512 Washtenaw Ave, Ypsilanti, MI', lat = 42.2508, lng = -83.6301 where id = c_dev;

  -- 1) Alex's completed baseline Deep Clean (3 weeks ago)
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng,
    accepted_at, started_at, completed_at, created_at)
  values (j_base, c_alex, c_crew, 'completed', 'subscription_deep_baseline', 'deep',
    now() - interval '21 days', now() - interval '21 days' + interval '4 hours',
    300, 260, 225, 'Two-story house. Kitchen + living room open plan downstairs, bedroom and main bath upstairs.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143,
    now() - interval '23 days', now() - interval '21 days', now() - interval '21 days' + interval '4 hours', now() - interval '24 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_base, 'Kitchen', 0, 'Grease on the range hood and backsplash. Inside of microwave too.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_base, 'Main Bath', 1, 'Soap scum on the tub glass, grout needs scrubbing.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', p||'bathroom-clean.svg', true),
    (j_base, 'Living Room', 2, 'Dog hair on the couch and baseboards.', p||'living-dirty.svg', p||'living-dirty.svg', p||'living-clean.svg', true),
    (j_base, 'Bedroom', 3, 'Dust ceiling fan + under the bed.', p||'bedroom-dirty.svg', p||'bedroom-dirty.svg', p||'bedroom-clean.svg', true);
  insert into payments (job_id, customer_id, amount, kind, created_at) values
    (j_base, c_alex, 300, 'authorization', now() - interval '24 days'),
    (j_base, c_alex, 300, 'capture', now() - interval '21 days');
  update profiles set baseline_job_id = j_base where id = c_alex;

  -- 2) Alex's maintenance clean, in progress right now
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, accepted_at, started_at, created_at)
  values (j_active, c_alex, c_crew, 'in_progress', 'subscription_maintenance', 'standard',
    date_trunc('hour', now()) - interval '1 hour', date_trunc('hour', now()) + interval '2 hours',
    128, 150, 96, 'Same layout as baseline. Spare key in the lockbox, code 4417. Dog (Biscuit) will be in the backyard.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143,
    now() - interval '2 days', now() - interval '50 minutes', now() - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_active, 'Kitchen', 0, 'Counters + stovetop mainly. Dishes are done.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_active, 'Main Bath', 1, 'Tub and mirror.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', null, false),
    (j_active, 'Living Room', 2, 'Vacuum couch, the dog shed a lot this week.', p||'living-dirty.svg', null, null, false),
    (j_active, 'Bedroom', 3, 'Change sheets (clean set on the dresser).', p||'bedroom-dirty.svg', null, null, false);
  insert into payments (job_id, customer_id, amount, kind, created_at) values (j_active, c_alex, 128, 'authorization', now() - interval '3 days');
  insert into messages (job_id, sender_id, content, created_at) values
    (j_active, c_crew, 'Hi Alex! Jordan here, just arrived and got the key. Starting with the kitchen.', now() - interval '52 minutes'),
    (j_active, c_alex, 'Great, thank you! Biscuit is out back.', now() - interval '48 minutes'),
    (j_active, c_crew, 'Kitchen is done, moving on to the bathroom now.', now() - interval '12 minutes');

  -- 3) Two open jobs near the crew
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, created_at)
  values
    (j_open1, c_maria, 'open', 'pay_per_clean', 'deep',
      date_trunc('day', now()) + interval '1 day' + interval '10 hours', date_trunc('day', now()) + interval '1 day' + interval '13 hours',
      255, 210, 191.25, 'Second-floor apartment, buzzer #2B. Street parking on Packard.',
      '1020 Packard St, Ann Arbor, MI', 42.2689, -83.7362, now() - interval '2 hours'),
    (j_open2, c_dev, 'open', 'pay_per_clean', 'move_out',
      date_trunc('day', now()) + interval '2 days' + interval '9 hours', date_trunc('day', now()) + interval '2 days' + interval '14 hours',
      370, 300, 277.50, 'Move-out clean, unit is empty. Need the oven and fridge interiors done for the deposit check.',
      '512 Washtenaw Ave, Ypsilanti, MI', 42.2508, -83.6301, now() - interval '30 minutes');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url) values
    (j_open1, 'Kitchen', 0, 'Oven is pretty bad, sorry!', p||'kitchen-dirty.svg'),
    (j_open1, 'Bathroom', 1, 'Hard water stains on the faucet.', p||'bathroom-dirty.svg'),
    (j_open1, 'Living Room', 2, 'Hardwood floors, please no wet mop on the rug.', p||'living-dirty.svg'),
    (j_open2, 'Kitchen', 0, 'Fridge + oven interiors.', p||'kitchen-dirty.svg'),
    (j_open2, 'Bathroom', 1, 'Full scrub.', p||'bathroom-dirty.svg'),
    (j_open2, 'Bedroom 1', 2, 'Closet shelves + window tracks.', p||'bedroom-dirty.svg'),
    (j_open2, 'Bedroom 2', 3, 'Same as bedroom 1.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values
    (j_open1, c_maria, 255, 'authorization'),
    (j_open2, c_dev, 370, 'authorization');
end $$;

revoke execute on function public.reset_demo() from anon, public;
grant execute on function public.reset_demo() to authenticated;

select public.reset_demo();

-- ===== 20261127000004_lock_trigger_fn.sql =====
-- ClearSweep v0.1.0 — lock down trigger functions (revoke execute from API roles)

revoke execute on function public.handle_new_user() from authenticated, anon, public;
revoke execute on function public.touch_updated_at() from authenticated, anon, public;

-- ===== 20261127000005_payments_realtime_and_free_clean_scope.sql =====
-- ClearSweep v0.1.0 — payments realtime + block scope changes on credit-redeemed cleans
alter publication supabase_realtime add table public.payments;

create or replace function public.request_scope_adjustment(
  p_job_id uuid, p_price numeric, p_mins integer, p_reason text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_id uuid;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.credits_redeemed > 0 then raise exception 'Scope changes aren''t available on free (credit-redeemed) cleans'; end if;
  if v_job.status not in ('accepted', 'in_progress') then raise exception 'A scope change is already pending or the job is closed'; end if;
  if p_price is null or p_price <= 0 or p_mins is null or p_mins <= 0 or coalesce(trim(p_reason), '') = '' then
    raise exception 'Enter a price, time and reason';
  end if;
  insert into scope_adjustments (job_id, proposed_price, proposed_duration_mins, reason, prev_status)
  values (p_job_id, p_price, p_mins, p_reason, v_job.status) returning id into v_id;
  update jobs set status = 'scope_adjustment_pending' where id = p_job_id;
  return v_id;
end $$;

-- ===== 20261127000006_reset_demo_v2.sql =====
-- ClearSweep v0.1.1 — reset_demo v2
-- * No unguarded UPDATE (Supabase's safeupdate rejects it for API callers).
-- * Fixed job UUIDs so open pages on other devices survive a reset.
-- * Schedule windows computed in America/Detroit local time.
create or replace function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  j_base uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
  j_active uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  j_open1 uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  j_open2 uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  p text := '/demo/rooms/';
  tz text := 'America/Detroit';
  today_local timestamp := date_trunc('day', now() at time zone 'America/Detroit');
  hour_local timestamp := date_trunc('hour', now() at time zone 'America/Detroit');
begin
  -- profiles.baseline_job_id is ON DELETE SET NULL, so this also clears baselines.
  delete from jobs where true;

  update profiles set full_name = 'Alex Rivera', address = '215 N Huron St, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    clean_credits = 2, subscription_status = 'active' where id = c_alex;
  update profiles set full_name = 'Jordan Lee · Sparkle Squad', address = 'Depot Town, Ypsilanti, MI', lat = 42.2462, lng = -83.6066,
    crew_radius_miles = 25 where id = c_crew;
  update profiles set full_name = 'Maria Chen', address = '1020 Packard St, Ann Arbor, MI', lat = 42.2689, lng = -83.7362,
    clean_credits = 1, subscription_status = 'none' where id = c_maria;
  update profiles set full_name = 'Dev Patel', address = '512 Washtenaw Ave, Ypsilanti, MI', lat = 42.2508, lng = -83.6301,
    clean_credits = 0, subscription_status = 'none' where id = c_dev;

  -- 1) Alex's completed baseline Deep Clean (3 weeks ago)
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng,
    accepted_at, started_at, completed_at, created_at)
  values (j_base, c_alex, c_crew, 'completed', 'subscription_deep_baseline', 'deep',
    (today_local - interval '21 days' + interval '9 hours') at time zone tz,
    (today_local - interval '21 days' + interval '13 hours') at time zone tz,
    300, 260, 225, 'Two-story house. Kitchen + living room open plan downstairs, bedroom and main bath upstairs.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143,
    now() - interval '23 days', (today_local - interval '21 days' + interval '9 hours') at time zone tz,
    (today_local - interval '21 days' + interval '13 hours') at time zone tz, now() - interval '24 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_base, 'Kitchen', 0, 'Grease on the range hood and backsplash. Inside of microwave too.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_base, 'Main Bath', 1, 'Soap scum on the tub glass, grout needs scrubbing.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', p||'bathroom-clean.svg', true),
    (j_base, 'Living Room', 2, 'Dog hair on the couch and baseboards.', p||'living-dirty.svg', p||'living-dirty.svg', p||'living-clean.svg', true),
    (j_base, 'Bedroom', 3, 'Dust ceiling fan + under the bed.', p||'bedroom-dirty.svg', p||'bedroom-dirty.svg', p||'bedroom-clean.svg', true);
  insert into payments (job_id, customer_id, amount, kind, created_at) values
    (j_base, c_alex, 300, 'authorization', now() - interval '24 days'),
    (j_base, c_alex, 300, 'capture', now() - interval '21 days');
  update profiles set baseline_job_id = j_base where id = c_alex;

  -- 2) Alex's maintenance clean, in progress right now
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, accepted_at, started_at, created_at)
  values (j_active, c_alex, c_crew, 'in_progress', 'subscription_maintenance', 'standard',
    (hour_local - interval '1 hour') at time zone tz, (hour_local + interval '2 hours') at time zone tz,
    128, 150, 96, 'Same layout as baseline. Spare key in the lockbox, code 4417. Dog (Biscuit) will be in the backyard.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143,
    now() - interval '2 days', now() - interval '50 minutes', now() - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_active, 'Kitchen', 0, 'Counters + stovetop mainly. Dishes are done.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_active, 'Main Bath', 1, 'Tub and mirror.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', null, false),
    (j_active, 'Living Room', 2, 'Vacuum couch, the dog shed a lot this week.', p||'living-dirty.svg', null, null, false),
    (j_active, 'Bedroom', 3, 'Change sheets (clean set on the dresser).', p||'bedroom-dirty.svg', null, null, false);
  insert into payments (job_id, customer_id, amount, kind, created_at) values (j_active, c_alex, 128, 'authorization', now() - interval '3 days');
  insert into messages (job_id, sender_id, content, created_at) values
    (j_active, c_crew, 'Hi Alex! Jordan here, just arrived and got the key. Starting with the kitchen.', now() - interval '52 minutes'),
    (j_active, c_alex, 'Great, thank you! Biscuit is out back.', now() - interval '48 minutes'),
    (j_active, c_crew, 'Kitchen is done, moving on to the bathroom now.', now() - interval '12 minutes');

  -- 3) Two open jobs near the crew (local-time windows)
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, created_at)
  values
    (j_open1, c_maria, 'open', 'pay_per_clean', 'deep',
      (today_local + interval '1 day 10 hours') at time zone tz, (today_local + interval '1 day 13 hours') at time zone tz,
      255, 210, 191.25, 'Second-floor apartment, buzzer #2B. Street parking on Packard.',
      '1020 Packard St, Ann Arbor, MI', 42.2689, -83.7362, now() - interval '2 hours'),
    (j_open2, c_dev, 'open', 'pay_per_clean', 'move_out',
      (today_local + interval '2 days 9 hours') at time zone tz, (today_local + interval '2 days 14 hours') at time zone tz,
      370, 300, 277.50, 'Move-out clean, unit is empty. Need the oven and fridge interiors done for the deposit check.',
      '512 Washtenaw Ave, Ypsilanti, MI', 42.2508, -83.6301, now() - interval '30 minutes');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url) values
    (j_open1, 'Kitchen', 0, 'Oven is pretty bad, sorry!', p||'kitchen-dirty.svg'),
    (j_open1, 'Bathroom', 1, 'Hard water stains on the faucet.', p||'bathroom-dirty.svg'),
    (j_open1, 'Living Room', 2, 'Hardwood floors, please no wet mop on the rug.', p||'living-dirty.svg'),
    (j_open2, 'Kitchen', 0, 'Fridge + oven interiors.', p||'kitchen-dirty.svg'),
    (j_open2, 'Bathroom', 1, 'Full scrub.', p||'bathroom-dirty.svg'),
    (j_open2, 'Bedroom 1', 2, 'Closet shelves + window tracks.', p||'bedroom-dirty.svg'),
    (j_open2, 'Bedroom 2', 3, 'Same as bedroom 1.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values
    (j_open1, c_maria, 255, 'authorization'),
    (j_open2, c_dev, 370, 'authorization');
end $$;

revoke execute on function public.reset_demo() from anon, public;
grant execute on function public.reset_demo() to authenticated;

select public.reset_demo();

-- ===== 20261127000007_v02_schema.sql =====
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

-- ===== 20261127000008_v02_pricing_and_flow.sql =====
-- ClearSweep v0.2.0 — pricing engine (compute_quote/quote_job), booking, cancellation, checkpoints, walk-through review, auto-approve cron, owner tools

create or replace function public.miles_between(lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision)
returns numeric language sql immutable set search_path = public as $$
  select (2 * 3958.8 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2))))::numeric;
$$;

create or replace function public.room_checkpoints(p_type text, p_tier text) returns jsonb
language sql immutable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('label', l, 'done', false)), '[]'::jsonb) from unnest(
    case p_type
      when 'kitchen' then array['Counters & backsplash','Stovetop & range hood','Sink & faucet','Appliance exteriors','Floor']
      when 'bathroom' then array['Toilet','Tub / shower & glass','Sink, vanity & mirror','Floor']
      when 'bedroom' then array['Dust surfaces','Bed made / linens','Floor & under bed']
      when 'living' then array['Dust surfaces','Upholstery vacuumed','Floor']
      else array['Surfaces','Floor'] end
    || case when p_tier in ('deep','move_out') then array['Baseboards, vents & door frames'] else array[]::text[] end
    || case when p_tier = 'move_out' and p_type = 'kitchen' then array['Inside oven, fridge & cabinets'] else array[]::text[] end
  ) as l;
$$;

-- Pure pricing engine (BrightClean rate card + nearest hub). Mirrors nothing client-side: the UI calls quote_job.
create or replace function public.compute_quote(
  p_booking_type text, p_tier text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_lat double precision, p_lng double precision,
  p_scheduled_window timestamptz, p_plan text
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  rc rate_card%rowtype; pl subscription_plans%rowtype; h hubs%rowtype;
  v_tier text := coalesce(p_tier, 'deep');
  v_sqft integer := greatest(coalesce(p_sqft, 1200), 300);
  v_beds integer := greatest(coalesce(p_bedrooms, 1), 0);
  v_baths integer := ceil(greatest(coalesce(p_bathrooms, 1), 0));
  v_cond text := coalesce(p_condition, 'moderate');
  lines jsonb := '[]'::jsonb;
  deep numeric; amt numeric; units integer; floor_pct numeric := 0; cond_m numeric; f text;
  sub numeric; full_value numeric; disc numeric := 0; tier_factor numeric;
  dist numeric; free_r numeric; travel numeric := 0; travel_cl numeric := 0;
  is_rush boolean := false; rush_fee numeric := 0; total numeric; deposit numeric; labor numeric; payout numeric;
begin
  select * into rc from rate_card where id = 1;
  if p_plan is not null then select * into pl from subscription_plans where id = p_plan; end if;

  if p_booking_type = 'baseline_deep' then
    if v_tier not in ('deep', 'move_out') then v_tier := 'deep'; end if;
  elsif p_booking_type = 'subscription_maintenance' then v_tier := 'standard';
  elsif p_booking_type = 'credit_deep' then v_tier := 'deep';
  end if;

  deep := rc.deep_base;
  lines := lines || jsonb_build_object('label', format('Deep-clean base · up to %s sq ft, %s bd / %s ba', to_char(rc.base_sqft, 'FM9,999'), rc.base_bedrooms, rc.base_bathrooms), 'amount', rc.deep_base);
  units := greatest(0, ceil((v_sqft - rc.base_sqft) / 100.0));
  if units > 0 then
    amt := units * rc.per_100_sqft; deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('+%s sq ft', to_char(units * 100, 'FM99,999')), 'amount', amt);
  end if;
  if v_beds > rc.base_bedrooms then
    amt := (v_beds - rc.base_bedrooms) * rc.extra_bedroom; deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('+%s bedroom(s)', v_beds - rc.base_bedrooms), 'amount', amt);
  end if;
  if v_baths > rc.base_bathrooms then
    amt := (v_baths - rc.base_bathrooms) * rc.extra_bathroom; deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('+%s bathroom(s)', v_baths - rc.base_bathrooms), 'amount', amt);
  end if;
  foreach f in array coalesce(p_flooring, '{}'::text[]) loop
    floor_pct := floor_pct + coalesce((rc.flooring_pct ->> f)::numeric, 0);
  end loop;
  if floor_pct > 0 then
    amt := round(deep * floor_pct, 2); deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('Flooring care (%s)', array_to_string(p_flooring, ', ')), 'amount', amt);
  end if;
  cond_m := coalesce((rc.condition_mult ->> v_cond)::numeric, 1);
  if cond_m <> 1 then
    amt := round(deep * (cond_m - 1), 2); deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('Condition: %s', v_cond), 'amount', amt);
  end if;

  if v_tier = 'move_out' then
    amt := round(deep * (rc.move_out_mult - 1), 2);
    lines := lines || jsonb_build_object('label', 'Move-in / move-out extras (inside appliances, cabinets)', 'amount', amt);
    sub := deep + amt; tier_factor := rc.move_out_mult;
  elsif v_tier = 'standard' then
    sub := round(deep * rc.maintenance_ratio, 2); tier_factor := rc.maintenance_ratio;
    lines := jsonb_build_array(
      jsonb_build_object('label', 'Your home''s deep-clean rate', 'amount', deep, 'muted', true),
      jsonb_build_object('label', format('Maintenance clean · %s%% of deep rate', round(rc.maintenance_ratio * 100)), 'amount', sub));
  else
    sub := deep; tier_factor := 1;
  end if;

  if p_booking_type = 'subscription_maintenance' and pl.id is not null then
    disc := round(sub * pl.maintenance_discount, 2);
    lines := lines || jsonb_build_object('label', format('%s plan discount (−%s%%)', pl.label, round(pl.maintenance_discount * 100)), 'amount', -disc);
    sub := sub - disc;
  end if;
  full_value := sub;
  if p_booking_type = 'credit_deep' then
    lines := lines || jsonb_build_object('label', 'Deep-clean credit applied', 'amount', -sub);
    sub := 0;
  end if;

  labor := greatest(1.5, round(((v_sqft::numeric / rc.sqft_per_labor_hour) + 0.5 * v_baths) * cond_m * tier_factor * (1 + floor_pct) * 2) / 2);

  if p_lat is not null and p_lng is not null then
    select * into h from hubs where active order by miles_between(lat, lng, p_lat, p_lng) limit 1;
    if h.id is not null then
      dist := round(miles_between(h.lat, h.lng, p_lat, p_lng), 1);
      free_r := coalesce(h.free_radius_miles, rc.travel_free_miles);
      if dist > free_r then
        travel := round((dist - free_r) * rc.travel_per_mile, 2);
        travel_cl := round(travel * rc.travel_cleaner_share, 2);
        lines := lines || jsonb_build_object('label', format('Travel · %s mi from %s hub (%s mi free, $%s/mi)', dist, h.name, free_r, rc.travel_per_mile), 'amount', travel);
      end if;
    end if;
  end if;

  if p_scheduled_window is not null and p_scheduled_window < now() + make_interval(hours => rc.rush_hours) then
    is_rush := true;
    rush_fee := round(full_value * rc.rush_pct * (1 - coalesce(pl.rush_discount, 0)), 2);
    lines := lines || jsonb_build_object('label', format('Emergency / rush (within %s h)%s', rc.rush_hours,
      case when coalesce(pl.rush_discount, 0) > 0 then format(' · %s plan −%s%%', pl.label, round(pl.rush_discount * 100)) else '' end), 'amount', rush_fee);
  end if;

  total := sub + rush_fee + travel;
  deposit := round(total * rc.deposit_pct, 2);
  payout := round((full_value + rush_fee) * rc.cleaner_pay_pct, 2) + travel_cl;

  return jsonb_build_object(
    'booking_type', p_booking_type, 'tier', v_tier, 'lines', lines,
    'deep_rate', deep, 'clean_subtotal', sub, 'full_value', full_value, 'discount', disc,
    'distance_miles', dist, 'hub_id', h.id, 'hub_name', h.name, 'free_radius_miles', free_r,
    'travel_fee', travel, 'travel_fee_cleaner', travel_cl, 'travel_fee_business', travel - travel_cl,
    'rush', is_rush, 'rush_fee', rush_fee,
    'total', total, 'deposit', deposit, 'balance', total - deposit, 'deposit_pct', rc.deposit_pct,
    'labor_hours', labor, 'crew_payout', payout, 'business_take', total - payout,
    'plan_id', pl.id, 'cancel_free_hours', rc.cancel_free_hours, 'rush_hours', rc.rush_hours);
end $$;

create or replace function public.quote_job(
  p_booking_type text, p_tier text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_lat double precision, p_lng double precision,
  p_scheduled_window timestamptz default null, p_plan text default null
) returns jsonb
language sql stable security definer set search_path = public as $$
  select public.compute_quote(p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_lat, p_lng, p_scheduled_window,
    coalesce(p_plan, (select subscription_plan from profiles where id = auth.uid())));
$$;

-- p_rooms: [{ room_name, room_type, customer_note, customer_photo_url, detail_photos: [{checkpoint, url}] }]
create or replace function public.book_clean(
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  me profiles%rowtype; q jsonb; v_job uuid; v_plan text; r jsonb; d jsonb; v_room uuid; v_type text; i int := 0;
  v_rooms int := coalesce(jsonb_array_length(p_rooms), 0);
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null or me.role <> 'customer' then raise exception 'Only customers can book'; end if;
  if v_rooms = 0 then raise exception 'Add at least one room'; end if;
  if v_rooms > 20 then raise exception 'Too many rooms'; end if;
  if coalesce(trim(p_address), '') = '' then raise exception 'Enter an address'; end if;
  if p_booking_type not in ('baseline_deep', 'one_time', 'subscription_maintenance', 'credit_deep') then raise exception 'Invalid booking type'; end if;
  if p_scheduled_window is null or p_scheduled_window < now() - interval '1 hour' then raise exception 'Pick a time in the future'; end if;

  if me.baseline_job_id is null and p_booking_type <> 'baseline_deep' then
    raise exception 'New clients start with a baseline Deep Clean. It sets the standard every later clean is checked against.';
  end if;
  if p_booking_type = 'baseline_deep' then
    if me.baseline_job_id is not null then raise exception 'Your baseline is already set'; end if;
    if exists (select 1 from jobs where customer_id = me.id and booking_type = 'baseline_deep' and status not in ('cancelled', 'completed')) then
      raise exception 'Your baseline Deep Clean is already booked';
    end if;
    if p_plan is not null and not exists (select 1 from subscription_plans where id = p_plan) then raise exception 'Unknown plan'; end if;
    v_plan := p_plan;
  elsif p_booking_type in ('subscription_maintenance', 'credit_deep') then
    if me.subscription_status <> 'active' then raise exception 'This needs an active subscription'; end if;
    v_plan := me.subscription_plan;
    if p_booking_type = 'credit_deep' then
      if me.clean_credits < 1 then raise exception 'No deep-clean credits left'; end if;
      update profiles set clean_credits = clean_credits - 1 where id = me.id;
    end if;
  end if;

  q := compute_quote(p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
                     p_lat, p_lng, p_scheduled_window, coalesce(v_plan, me.subscription_plan));

  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, credits_redeemed, layout_notes, address, lat, lng,
    hub_id, distance_miles, clean_subtotal, travel_fee, travel_fee_cleaner, rush, rush_fee, deposit_amount,
    sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote)
  values (me.id, p_booking_type, q ->> 'tier', p_scheduled_window, p_scheduled_end,
    (q ->> 'total')::numeric, round((q ->> 'labor_hours')::numeric * 60), (q ->> 'crew_payout')::numeric,
    case when p_booking_type = 'credit_deep' then 1 else 0 end, p_layout_notes, p_address, p_lat, p_lng,
    nullif(q ->> 'hub_id', '')::uuid, (q ->> 'distance_miles')::numeric, (q ->> 'clean_subtotal')::numeric,
    (q ->> 'travel_fee')::numeric, (q ->> 'travel_fee_cleaner')::numeric, (q ->> 'rush')::boolean, (q ->> 'rush_fee')::numeric,
    (q ->> 'deposit')::numeric, p_sqft, p_bedrooms, p_bathrooms, coalesce(p_flooring, '{}'), p_condition,
    (q ->> 'labor_hours')::numeric, v_plan, q)
  returning id into v_job;

  for r in select * from jsonb_array_elements(p_rooms) loop
    v_type := coalesce(nullif(r ->> 'room_type', ''), 'other');
    if v_type not in ('kitchen','bathroom','bedroom','living','other') then v_type := 'other'; end if;
    insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url)
    values (v_job, coalesce(nullif(trim(r ->> 'room_name'), ''), 'Room'), i, v_type, room_checkpoints(v_type, q ->> 'tier'),
            r ->> 'customer_note', r ->> 'customer_photo_url')
    returning id into v_room;
    for d in select * from jsonb_array_elements(coalesce(r -> 'detail_photos', '[]'::jsonb)) loop
      if coalesce(d ->> 'url', '') <> '' then
        insert into job_photos (job_id, room_id, stage, checkpoint, url, created_by)
        values (v_job, v_room, 'customer', d ->> 'checkpoint', d ->> 'url', me.id);
      end if;
    end loop;
    i := i + 1;
  end loop;

  insert into payments (job_id, customer_id, amount, kind, method_label)
  values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit', 'Test Visa •••• ' || coalesce(nullif(right(p_card_last4, 4), ''), '4242'));

  update profiles set address = p_address, lat = p_lat, lng = p_lng,
    home_sqft = coalesce(p_sqft, home_sqft), home_bedrooms = coalesce(p_bedrooms, home_bedrooms),
    home_bathrooms = coalesce(p_bathrooms, home_bathrooms), home_flooring = coalesce(p_flooring, home_flooring)
  where id = me.id;
  return v_job;
end $$;

create or replace function public.cancel_job(p_job_id uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; rc rate_card%rowtype; hrs numeric; refunded boolean;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be cancelled'; end if;
  select * into rc from rate_card where id = 1;
  hrs := extract(epoch from (v_job.scheduled_window - now())) / 3600;
  refunded := hrs >= rc.cancel_free_hours;
  insert into payments (job_id, customer_id, amount, kind)
  values (v_job.id, v_job.customer_id, case when refunded then -v_job.deposit_amount else v_job.deposit_amount end,
          case when refunded then 'refund' else 'forfeit' end);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason where id = v_job.id;
  return jsonb_build_object('refunded', refunded, 'deposit', v_job.deposit_amount, 'hours_before', round(hrs, 1),
    'cancel_free_hours', rc.cancel_free_hours);
end $$;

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
  if p_completed is true and coalesce(p_after_url, v_room.crew_after_photo_url) is null then
    raise exception 'Upload an After photo first';
  end if;
  update job_rooms set
    crew_before_photo_url = coalesce(p_before_url, crew_before_photo_url),
    crew_after_photo_url = coalesce(p_after_url, crew_after_photo_url),
    is_completed = coalesce(p_completed, is_completed)
  where id = p_room_id;
end $$;

create or replace function public.crew_update_checkpoints(p_room_id uuid, p_checkpoints jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype;
begin
  select * into v_room from job_rooms where id = p_room_id;
  if v_room.id is null then raise exception 'Room not found'; end if;
  select * into v_job from jobs where id = v_room.job_id;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'scope_adjustment_pending', 'touch_up') then raise exception 'Start the job first'; end if;
  if jsonb_typeof(p_checkpoints) <> 'array' then raise exception 'Invalid checkpoints'; end if;
  update job_rooms set checkpoints = p_checkpoints where id = p_room_id;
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
  insert into job_photos (job_id, room_id, stage, checkpoint, url, created_by)
  values (v_job.id, p_room_id, p_stage, p_checkpoint, p_url, auth.uid()) returning id into v_id;
  return v_id;
end $$;

create or replace function public.submit_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_missing int; rc rate_card%rowtype; v_at timestamptz;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'touch_up') then raise exception 'Job is not in progress'; end if;
  select count(*) into v_missing from job_rooms where job_id = p_job_id and crew_after_photo_url is null;
  if v_missing > 0 then raise exception '% room(s) still need an After photo', v_missing; end if;
  select * into rc from rate_card where id = 1;
  v_at := now() + make_interval(hours => rc.auto_approve_hours);
  update job_rooms set is_completed = true, flagged = false where job_id = p_job_id;
  update jobs set status = 'pending_review', submitted_at = now(), auto_approve_at = v_at where id = p_job_id;
  return jsonb_build_object('job_id', p_job_id, 'payout', v_job.crew_payout, 'price', v_job.estimated_price,
    'duration_mins', round(extract(epoch from (now() - coalesce(v_job.started_at, now()))) / 60),
    'auto_approve_at', v_at, 'touch_up', v_job.status = 'touch_up');
end $$;

-- Kept for older clients: completing now means submitting for the customer's walk-through.
create or replace function public.complete_job(p_job_id uuid) returns jsonb
language sql security definer set search_path = public as $$ select public.submit_job(p_job_id); $$;

create or replace function public.finalize_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; pl subscription_plans%rowtype; v_balance numeric; v_credits int := 0;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.status <> 'pending_review' then raise exception 'Job is not awaiting review'; end if;
  v_balance := v_job.estimated_price - v_job.deposit_amount;
  update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null where id = p_job_id;
  if v_balance <> 0 then
    insert into payments (job_id, customer_id, amount, kind) values (p_job_id, v_job.customer_id, v_balance, 'balance');
  end if;
  if v_job.booking_type = 'baseline_deep' then
    if v_job.plan_id is not null then select * into pl from subscription_plans where id = v_job.plan_id; v_credits := pl.deep_credits_per_year; end if;
    update profiles set baseline_job_id = p_job_id,
      subscription_status = case when v_job.plan_id is not null then 'active' else subscription_status end,
      subscription_plan = coalesce(v_job.plan_id, subscription_plan),
      clean_credits = clean_credits + v_credits
    where id = v_job.customer_id;
  end if;
  return jsonb_build_object('job_id', p_job_id, 'balance_charged', v_balance, 'baseline_locked', v_job.booking_type = 'baseline_deep',
    'plan_activated', v_job.plan_id, 'credits_added', v_credits);
end $$;

-- p_flags: [{ "room_id": "...", "note": "..." }]
create or replace function public.review_job(p_job_id uuid, p_approve boolean, p_flags jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; f jsonb; n int := 0;
begin
  select * into v_job from jobs where id = p_job_id;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status <> 'pending_review' then raise exception 'This clean is not waiting for your review'; end if;
  if p_approve then return public.finalize_job(p_job_id); end if;
  for f in select * from jsonb_array_elements(coalesce(p_flags, '[]'::jsonb)) loop
    update job_rooms set flagged = true, is_completed = false, flag_note = nullif(trim(f ->> 'note'), '')
    where id = (f ->> 'room_id')::uuid and job_id = p_job_id;
    if found then n := n + 1; end if;
  end loop;
  if n = 0 then raise exception 'Flag at least one room for a touch-up'; end if;
  update jobs set status = 'touch_up', auto_approve_at = null where id = p_job_id;
  return jsonb_build_object('job_id', p_job_id, 'flagged_rooms', n);
end $$;

create or replace function public.auto_approve_due() returns integer
language plpgsql security definer set search_path = public as $$
declare j record; n int := 0;
begin
  for j in select id from jobs where status = 'pending_review' and auto_approve_at <= now() loop
    perform public.finalize_job(j.id); n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.request_scope_adjustment(p_job_id uuid, p_price numeric, p_mins integer, p_reason text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_id uuid;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.credits_redeemed > 0 then raise exception 'Scope changes aren''t available on credit-redeemed cleans'; end if;
  if v_job.status not in ('accepted', 'in_progress') then raise exception 'A scope change is already pending or the job is closed'; end if;
  if p_price is null or p_price <= 0 or p_mins is null or p_mins <= 0 or coalesce(trim(p_reason), '') = '' then
    raise exception 'Enter a price, time and reason';
  end if;
  insert into scope_adjustments (job_id, proposed_price, proposed_duration_mins, reason, prev_status)
  values (p_job_id, p_price, p_mins, p_reason, v_job.status) returning id into v_id;
  update jobs set status = 'scope_adjustment_pending' where id = p_job_id;
  return v_id;
end $$;

create or replace function public.respond_scope_adjustment(p_adjustment_id uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_adj scope_adjustments%rowtype; v_job jobs%rowtype; rc rate_card%rowtype; v_sub numeric;
begin
  select * into v_adj from scope_adjustments where id = p_adjustment_id for update;
  if v_adj.id is null then raise exception 'Adjustment not found'; end if;
  select * into v_job from jobs where id = v_adj.job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_adj.status <> 'pending' then raise exception 'Already answered'; end if;
  update scope_adjustments set status = case when p_approve then 'approved' else 'rejected' end, responded_at = now() where id = v_adj.id;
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

create or replace function public.set_online(p_online boolean) returns void
language sql security definer set search_path = public as $$
  update profiles set online = p_online where id = auth.uid();
$$;

-- ---------- Owner tools ----------
create or replace function public.update_rate_card(p jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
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
    updated_at = now(), updated_by = auth.uid()
  where id = 1;
end $$;

create or replace function public.upsert_hub(
  p_id uuid, p_name text, p_operator text, p_address text, p_lat double precision, p_lng double precision,
  p_free_radius_miles numeric default null, p_active boolean default true
) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if coalesce(trim(p_name), '') = '' or p_lat is null or p_lng is null then raise exception 'Name and location are required'; end if;
  if p_id is null then
    insert into hubs (name, operator, address, lat, lng, free_radius_miles, active)
    values (p_name, coalesce(p_operator, ''), coalesce(p_address, ''), p_lat, p_lng, p_free_radius_miles, coalesce(p_active, true))
    returning id into v_id;
  else
    update hubs set name = p_name, operator = coalesce(p_operator, operator), address = coalesce(p_address, address),
      lat = p_lat, lng = p_lng, free_radius_miles = p_free_radius_miles, active = coalesce(p_active, active)
    where id = p_id returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function public.owner_overview() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select jsonb_build_object(
    'by_status', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from jobs group by status) s),
    'revenue_completed', (select coalesce(sum(estimated_price), 0) from jobs where status = 'completed'),
    'cleaner_payouts', (select coalesce(sum(crew_payout), 0) from jobs where status = 'completed'),
    'travel_fees', (select coalesce(sum(travel_fee), 0) from jobs where status <> 'cancelled'),
    'deposits_held', (select coalesce(sum(deposit_amount), 0) from jobs where status in ('open','accepted','in_progress','scope_adjustment_pending','pending_review','touch_up')),
    'pipeline_value', (select coalesce(sum(estimated_price), 0) from jobs where status not in ('completed','cancelled')),
    'subscribers', (select count(*) from profiles where subscription_status = 'active'),
    'new_clients_pending_baseline', (select count(*) from jobs where booking_type = 'baseline_deep' and status not in ('completed','cancelled')),
    'avg_distance_miles', (select round(avg(distance_miles), 1) from jobs where distance_miles is not null),
    'outside_free_radius', (select count(*) from jobs where travel_fee > 0),
    'demand', (select coalesce(jsonb_agg(jsonb_build_object('lat', lat, 'lng', lng, 'value', estimated_price, 'status', status, 'distance', distance_miles)), '[]')
               from jobs where lat is not null and status <> 'cancelled')
  ) into res;
  return res;
end $$;

revoke execute on function public.compute_quote(text,text,integer,integer,numeric,text[],text,double precision,double precision,timestamptz,text) from public, anon, authenticated;
revoke execute on function public.finalize_job(uuid) from public, anon, authenticated;
revoke execute on function public.auto_approve_due() from public, anon, authenticated;
revoke execute on function public.miles_between(double precision,double precision,double precision,double precision) from anon;
revoke execute on function public.room_checkpoints(text,text) from anon;
grant execute on function public.quote_job(text,text,integer,integer,numeric,text[],text,double precision,double precision,timestamptz,text) to authenticated;
grant execute on function public.book_clean(text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text) to authenticated;
grant execute on function public.cancel_job(uuid,text) to authenticated;
grant execute on function public.crew_update_checkpoints(uuid,jsonb) to authenticated;
grant execute on function public.add_job_photo(uuid,text,text,text) to authenticated;
grant execute on function public.submit_job(uuid) to authenticated;
grant execute on function public.review_job(uuid,boolean,jsonb) to authenticated;
grant execute on function public.set_online(boolean) to authenticated;
grant execute on function public.update_rate_card(jsonb) to authenticated;
grant execute on function public.upsert_hub(uuid,text,text,text,double precision,double precision,numeric,boolean) to authenticated;
grant execute on function public.owner_overview() to authenticated;
revoke execute on function public.quote_job(text,text,integer,integer,numeric,text[],text,double precision,double precision,timestamptz,text) from anon, public;
revoke execute on function public.book_clean(text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text) from anon, public;
revoke execute on function public.cancel_job(uuid,text) from anon, public;
revoke execute on function public.crew_update_checkpoints(uuid,jsonb) from anon, public;
revoke execute on function public.add_job_photo(uuid,text,text,text) from anon, public;
revoke execute on function public.submit_job(uuid) from anon, public;
revoke execute on function public.review_job(uuid,boolean,jsonb) from anon, public;
revoke execute on function public.set_online(boolean) from anon, public;
revoke execute on function public.update_rate_card(jsonb) from anon, public;
revoke execute on function public.upsert_hub(uuid,text,text,text,double precision,double precision,numeric,boolean) from anon, public;
revoke execute on function public.owner_overview() from anon, public;

create extension if not exists pg_cron;
select cron.schedule('clearsweep-auto-approve', '*/10 * * * *', 'select public.auto_approve_due()');

-- ===== 20261127000009_v02_demo_seed.sql =====
-- ClearSweep v0.2.0 — demo seed: Priya + owner demo users, Ypsilanti hub, reset_demo() v3 with priced v0.2 jobs

do $$
declare u record;
begin
  for u in select * from (values
      ('55555555-5555-4555-8555-555555555555'::uuid, 'priya@clearsweep.demo', 'customer', 'Priya Shah'),
      ('66666666-6666-4666-8666-666666666666'::uuid, 'owner@clearsweep.demo', 'customer', 'BrightClean · Owner')
    ) as t(id, email, role, full_name)
  loop
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, email_change, email_change_token_new, recovery_token)
    values ('00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated', u.email,
      extensions.crypt('clearsweep-demo', extensions.gen_salt('bf')), now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('role', u.role, 'full_name', u.full_name), now(), now(), '', '', '', '')
    on conflict (id) do nothing;
    insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), u.id, u.id::text,
      jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true), 'email', now(), now(), now())
    on conflict do nothing;
  end loop;
end $$;
update public.profiles set role = 'owner' where id = '66666666-6666-4666-8666-666666666666';

create or replace function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  c_priya uuid := '55555555-5555-4555-8555-555555555555';
  c_owner uuid := '66666666-6666-4666-8666-666666666666';
  hub uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  j_base uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
  j_active uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  j_maria uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  j_dev uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  j_priya uuid := 'aaaaaaaa-0000-4000-8000-000000000005';
  p text := '/demo/rooms/';
  tz text := 'America/Detroit';
  today_local timestamp := date_trunc('day', now() at time zone 'America/Detroit');
  hour_local timestamp := date_trunc('hour', now() at time zone 'America/Detroit');
  q jsonb; w timestamptz; e timestamptz;
begin
  delete from jobs where true;
  delete from hubs where id = hub;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true);

  update profiles set full_name = 'Alex Rivera', address = '215 N Huron St, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    clean_credits = 2, subscription_status = 'active', subscription_plan = 'plus',
    home_sqft = 1400, home_bedrooms = 3, home_bathrooms = 2, home_flooring = '{hardwood,tile}' where id = c_alex;
  update profiles set full_name = 'Jordan Lee · Sparkle Squad', address = 'Depot Town, Ypsilanti, MI', lat = 42.2462, lng = -83.6066,
    crew_radius_miles = 25, online = true where id = c_crew;
  update profiles set full_name = 'Maria Chen', address = '1020 Packard St, Ann Arbor, MI', lat = 42.2689, lng = -83.7362,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 1100, home_bedrooms = 2, home_bathrooms = 1, home_flooring = '{carpet,tile}' where id = c_maria;
  update profiles set full_name = 'Dev Patel', address = '512 Washtenaw Ave, Ypsilanti, MI', lat = 42.2508, lng = -83.6301,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 1800, home_bedrooms = 4, home_bathrooms = 2.5, home_flooring = '{vinyl}' where id = c_dev;
  update profiles set full_name = 'Priya Shah', address = '118 W Main St, Brighton, MI', lat = 42.5295, lng = -83.7802,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 2400, home_bedrooms = 4, home_bathrooms = 3, home_flooring = '{carpet,hardwood}' where id = c_priya;
  update profiles set full_name = 'BrightClean · Owner', role = 'owner', address = '410 E Cross St, Ypsilanti, MI',
    lat = 42.2459, lng = -83.6087 where id = c_owner;

  q := compute_quote('baseline_deep', 'deep', 1400, 3, 2, '{hardwood,tile}', 'moderate', 42.2437, -83.6143, null, 'plus');
  w := (today_local - interval '21 days' + interval '9 hours') at time zone tz; e := w + interval '5 hours';
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition,
    labor_hours, plan_id, quote, accepted_at, started_at, submitted_at, approved_at, completed_at, created_at)
  values (j_base, c_alex, c_crew, 'completed', 'baseline_deep', 'deep', w, e,
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Two-story house. Kitchen + living room open plan downstairs, bedroom and main bath upstairs.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143, hub, (q->>'distance_miles')::numeric,
    (q->>'clean_subtotal')::numeric, 0, 0, (q->>'deposit')::numeric, 1400, 3, 2, '{hardwood,tile}', 'moderate',
    (q->>'labor_hours')::numeric, 'plus', q, w - interval '2 days', w, e, e + interval '2 hours', e + interval '2 hours', w - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_base, 'Kitchen', 0, 'kitchen', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('kitchen','deep')) c), 'Grease on the range hood and backsplash.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_base, 'Main Bath', 1, 'bathroom', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('bathroom','deep')) c), 'Soap scum on the tub glass, grout needs scrubbing.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', p||'bathroom-clean.svg', true),
    (j_base, 'Living Room', 2, 'living', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('living','deep')) c), 'Dog hair on the couch and baseboards.', p||'living-dirty.svg', p||'living-dirty.svg', p||'living-clean.svg', true),
    (j_base, 'Bedroom', 3, 'bedroom', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('bedroom','deep')) c), 'Dust ceiling fan + under the bed.', p||'bedroom-dirty.svg', p||'bedroom-dirty.svg', p||'bedroom-clean.svg', true);
  insert into payments (job_id, customer_id, amount, kind, created_at) values
    (j_base, c_alex, (q->>'deposit')::numeric, 'deposit', w - interval '3 days'),
    (j_base, c_alex, (q->>'balance')::numeric, 'balance', e + interval '2 hours');
  update profiles set baseline_job_id = j_base where id = c_alex;

  q := compute_quote('subscription_maintenance', 'standard', 1400, 3, 2, '{hardwood,tile}', 'light', 42.2437, -83.6143, null, 'plus');
  w := (hour_local - interval '1 hour') at time zone tz; e := w + interval '3 hours';
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote,
    accepted_at, started_at, created_at)
  values (j_active, c_alex, c_crew, 'in_progress', 'subscription_maintenance', 'standard', w, e,
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Same layout as baseline. Spare key in the lockbox, code 4417. Dog (Biscuit) will be in the backyard.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143, hub, (q->>'distance_miles')::numeric,
    (q->>'clean_subtotal')::numeric, (q->>'deposit')::numeric, 1400, 3, 2, '{hardwood,tile}', 'light',
    (q->>'labor_hours')::numeric, 'plus', q, now() - interval '2 days', now() - interval '50 minutes', now() - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_active, 'Kitchen', 0, 'kitchen', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('kitchen','standard')) c), 'Counters + stovetop mainly. Dishes are done.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_active, 'Main Bath', 1, 'bathroom', '[{"label":"Toilet","done":true},{"label":"Tub / shower & glass","done":true},{"label":"Sink, vanity & mirror","done":false},{"label":"Floor","done":false}]', 'Tub and mirror.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', null, false),
    (j_active, 'Living Room', 2, 'living', room_checkpoints('living','standard'), 'Vacuum couch, the dog shed a lot this week.', p||'living-dirty.svg', null, null, false),
    (j_active, 'Bedroom', 3, 'bedroom', room_checkpoints('bedroom','standard'), 'Change sheets (clean set on the dresser).', p||'bedroom-dirty.svg', null, null, false);
  insert into payments (job_id, customer_id, amount, kind, created_at) values (j_active, c_alex, (q->>'deposit')::numeric, 'deposit', now() - interval '3 days');
  insert into messages (job_id, sender_id, content, created_at) values
    (j_active, c_crew, 'Hi Alex! Jordan here, just arrived and got the key. Starting with the kitchen.', now() - interval '52 minutes'),
    (j_active, c_alex, 'Great, thank you! Biscuit is out back.', now() - interval '48 minutes'),
    (j_active, c_crew, 'Kitchen is done, moving on to the bathroom now.', now() - interval '12 minutes');

  q := compute_quote('baseline_deep', 'deep', 1100, 2, 1, '{carpet,tile}', 'heavy', 42.2689, -83.7362, null, null);
  w := (today_local + interval '1 day 10 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, quote, created_at)
  values (j_maria, c_maria, 'open', 'baseline_deep', 'deep', w, w + interval '5 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Second-floor apartment, buzzer #2B. Street parking on Packard.', '1020 Packard St, Ann Arbor, MI', 42.2689, -83.7362, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 1100, 2, 1, '{carpet,tile}', 'heavy', (q->>'labor_hours')::numeric, q, now() - interval '2 hours');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_maria, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','deep'), 'Oven is pretty bad, sorry!', p||'kitchen-dirty.svg'),
    (j_maria, 'Bathroom', 1, 'bathroom', room_checkpoints('bathroom','deep'), 'Hard water stains on the faucet.', p||'bathroom-dirty.svg'),
    (j_maria, 'Living Room', 2, 'living', room_checkpoints('living','deep'), 'Carpet in here, please spot-treat the stain by the couch.', p||'living-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_maria, c_maria, (q->>'deposit')::numeric, 'deposit');

  q := compute_quote('baseline_deep', 'move_out', 1800, 4, 2.5, '{vinyl}', 'moderate', 42.2508, -83.6301, null, null);
  w := (today_local + interval '2 days 9 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, quote, created_at)
  values (j_dev, c_dev, 'open', 'baseline_deep', 'move_out', w, w + interval '7 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Move-out clean, unit is empty. Need the oven and fridge interiors done for the deposit check.',
    '512 Washtenaw Ave, Ypsilanti, MI', 42.2508, -83.6301, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 1800, 4, 2.5, '{vinyl}', 'moderate', (q->>'labor_hours')::numeric, q, now() - interval '30 minutes');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_dev, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','move_out'), 'Fridge + oven interiors.', p||'kitchen-dirty.svg'),
    (j_dev, 'Bathroom', 1, 'bathroom', room_checkpoints('bathroom','move_out'), 'Full scrub.', p||'bathroom-dirty.svg'),
    (j_dev, 'Bedroom 1', 2, 'bedroom', room_checkpoints('bedroom','move_out'), 'Closet shelves + window tracks.', p||'bedroom-dirty.svg'),
    (j_dev, 'Bedroom 2', 3, 'bedroom', room_checkpoints('bedroom','move_out'), 'Same as bedroom 1.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_dev, c_dev, (q->>'deposit')::numeric, 'deposit');

  q := compute_quote('baseline_deep', 'deep', 2400, 4, 3, '{carpet,hardwood}', 'moderate', 42.5295, -83.7802, null, 'essential');
  w := (today_local + interval '3 days 13 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, created_at)
  values (j_priya, c_priya, 'open', 'baseline_deep', 'deep', w, w + interval '6 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Ranch with finished basement. Two cats, they hide. Garage code at the door.',
    '118 W Main St, Brighton, MI', 42.5295, -83.7802, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 2400, 4, 3, '{carpet,hardwood}', 'moderate', (q->>'labor_hours')::numeric, 'essential', q, now() - interval '20 minutes');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_priya, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','deep'), 'Cabinet fronts are sticky.', p||'kitchen-dirty.svg'),
    (j_priya, 'Primary Bath', 1, 'bathroom', room_checkpoints('bathroom','deep'), 'Glass shower door needs descaling.', p||'bathroom-dirty.svg'),
    (j_priya, 'Family Room', 2, 'living', room_checkpoints('living','deep'), 'Cat hair everywhere.', p||'living-dirty.svg'),
    (j_priya, 'Primary Bedroom', 3, 'bedroom', room_checkpoints('bedroom','deep'), 'Ceiling fan + blinds.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_priya, c_priya, (q->>'deposit')::numeric, 'deposit');
end $$;

revoke execute on function public.reset_demo() from anon, public;
grant execute on function public.reset_demo() to authenticated;
select public.reset_demo();

-- ===== 20261127000010_finalize_plan_flag.sql =====
-- ClearSweep v0.2.1 — finalize_job: report plan_activated only when a baseline activates a plan
create or replace function public.finalize_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; pl subscription_plans%rowtype; v_balance numeric; v_credits int := 0; v_activated text;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.status <> 'pending_review' then raise exception 'Job is not awaiting review'; end if;
  v_balance := v_job.estimated_price - v_job.deposit_amount;
  update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null where id = p_job_id;
  if v_balance <> 0 then
    insert into payments (job_id, customer_id, amount, kind) values (p_job_id, v_job.customer_id, v_balance, 'balance');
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
revoke execute on function public.finalize_job(uuid) from public, anon, authenticated;

-- ===== 20261127000011_touchup_requires_new_after.sql =====
-- ClearSweep v0.2.1 — flagged rooms lose their After photo so a touch-up needs a fresh shot before resubmitting
create or replace function public.review_job(p_job_id uuid, p_approve boolean, p_flags jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; f jsonb; n int := 0;
begin
  select * into v_job from jobs where id = p_job_id;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status <> 'pending_review' then raise exception 'This clean is not waiting for your review'; end if;
  if p_approve then return public.finalize_job(p_job_id); end if;
  for f in select * from jsonb_array_elements(coalesce(p_flags, '[]'::jsonb)) loop
    update job_rooms set flagged = true, is_completed = false, flag_note = nullif(trim(f ->> 'note'), ''),
      crew_after_photo_url = null
    where id = (f ->> 'room_id')::uuid and job_id = p_job_id;
    if found then n := n + 1; end if;
  end loop;
  if n = 0 then raise exception 'Flag at least one room for a touch-up'; end if;
  update jobs set status = 'touch_up', auto_approve_at = null where id = p_job_id;
  return jsonb_build_object('job_id', p_job_id, 'flagged_rooms', n);
end $$;
revoke execute on function public.review_job(uuid,boolean,jsonb) from anon, public;
grant execute on function public.review_job(uuid,boolean,jsonb) to authenticated;

-- ===== 20261128000012_booking_integrity.sql =====
-- Persist the checkout attempt alongside the booking so a lost response can be retried.
alter table public.jobs add column booking_request_id uuid;
create unique index jobs_customer_request_idx on public.jobs (customer_id, booking_request_id)
  where booking_request_id is not null;

create function public.confirm_clean(
  p_request_id uuid, p_expected_total numeric, p_expected_deposit numeric, p_expected_cancel_hours numeric,
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  customer uuid; booked jobs%rowtype;
begin
  select id into customer from profiles where id = auth.uid() and role = 'customer' for update;
  if customer is null then raise exception 'Only customers can book'; end if;
  if p_request_id is null then raise exception 'Missing checkout reference'; end if;
  select * into booked from jobs where customer_id = customer and booking_request_id = p_request_id;
  if found then return booked.id; end if;

  if p_scheduled_window is null or p_scheduled_window <= now()
     or p_scheduled_end is null or p_scheduled_end <= p_scheduled_window then
    raise exception 'Choose a new arrival window';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rooms) r
             where nullif(trim(r ->> 'room_name'), '') is null
                or nullif(trim(r ->> 'customer_photo_url'), '') is null) then
    raise exception 'Every room needs a name and an overview photo';
  end if;
  booked.id := public.book_clean(p_booking_type, p_tier, p_address, p_lat, p_lng,
    p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition, p_scheduled_window,
    p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
  update jobs set booking_request_id = p_request_id where id = booked.id returning * into booked;
  if booked.estimated_price is distinct from p_expected_total
     or booked.deposit_amount is distinct from p_expected_deposit
     or (booked.quote ->> 'cancel_free_hours')::numeric is distinct from p_expected_cancel_hours then
    -- Raising rolls back the job, rooms, deposit, and any redeemed credit together.
    raise exception using errcode = 'CS001', message = 'Your quote changed. Review the updated estimate before confirming.';
  end if;
  return booked.id;
end $$;

revoke all on function public.confirm_clean(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text) from public, anon;
grant execute on function public.confirm_clean(uuid,numeric,numeric,numeric,text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text) to authenticated;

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
  insert into payments (job_id, customer_id, amount, kind)
  values (v_job.id, v_job.customer_id, case when refunded then -v_job.deposit_amount else v_job.deposit_amount end,
          case when refunded then 'refund' else 'forfeit' end);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason where id = v_job.id;
  return jsonb_build_object('refunded', refunded, 'deposit', v_job.deposit_amount, 'hours_before', round(hrs, 1),
    'cancel_free_hours', free_hours);
end $$;

-- If the cancellation deadline passes while the sheet is open, ask for fresh consent.
create function public.confirm_cancellation(p_job_id uuid, p_reason text, p_expect_refund boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare result jsonb;
begin
  result := public.cancel_job(p_job_id, p_reason);
  if (result ->> 'deposit')::numeric > 0 and (result ->> 'refunded')::boolean is distinct from p_expect_refund then
    raise exception using errcode = 'CS002', detail = result->>'refunded', message = 'The cancellation deadline changed the refund. Review the amount and confirm again.';
  end if;
  return result;
end $$;
revoke all on function public.confirm_cancellation(uuid,text,boolean) from public, anon;
grant execute on function public.confirm_cancellation(uuid,text,boolean) to authenticated;

-- Serialize competing review, touch-up and scheduled approval decisions.
create or replace function public.review_job(p_job_id uuid, p_approve boolean, p_flags jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; f jsonb; n int := 0;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status <> 'pending_review' then raise exception 'This clean is not waiting for your review'; end if;
  if p_approve then return public.finalize_job(p_job_id); end if;
  for f in select * from jsonb_array_elements(coalesce(p_flags, '[]'::jsonb)) loop
    update job_rooms set flagged = true, is_completed = false, flag_note = nullif(trim(f ->> 'note'), ''),
      crew_after_photo_url = null
    where id = (f ->> 'room_id')::uuid and job_id = p_job_id;
    if found then n := n + 1; end if;
  end loop;
  if n = 0 then raise exception 'Flag at least one room for a touch-up'; end if;
  update jobs set status = 'touch_up', auto_approve_at = null where id = p_job_id;
  return jsonb_build_object('job_id', p_job_id, 'flagged_rooms', n);
end $$;

create or replace function public.auto_approve_due() returns integer
language plpgsql security definer set search_path = public as $$
declare j record; n int := 0;
begin
  for j in select id from jobs where status = 'pending_review' and auto_approve_at <= now() order by id for update skip locked loop
    perform public.finalize_job(j.id); n := n + 1;
  end loop;
  return n;
end $$;

-- Keep one owner tab from overwriting pricing changes saved in another.
create function public.save_rate_card(p jsonb, p_expected_updated_at timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare current_version timestamptz;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select updated_at into strict current_version from rate_card where id = 1 for update;
  if current_version is distinct from p_expected_updated_at then
    raise exception using errcode = 'CS003', message = 'Rates changed in another session. Review the latest rates before saving.';
  end if;
  perform public.update_rate_card(p);
end $$;
revoke all on function public.save_rate_card(jsonb,timestamptz) from public, anon;
grant execute on function public.save_rate_card(jsonb,timestamptz) to authenticated;

-- ===== 20261128000013_demo_accounts.sql =====
-- Create a first-time customer and limit interactive resets to seeded accounts.
do $$
declare u record;
begin
  for u in select * from (values
      ('77777777-7777-4777-8777-777777777777'::uuid, 'new@clearsweep.demo', 'customer', 'Sam Brooks')
    ) as t(id, email, role, full_name)
  loop
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, email_change, email_change_token_new, recovery_token)
    values ('00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated', u.email,
      extensions.crypt('clearsweep-demo', extensions.gen_salt('bf')), now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('role', u.role, 'full_name', u.full_name), now(), now(), '', '', '', '')
    on conflict (id) do nothing;
    insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), u.id, u.id::text,
      jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true), 'email', now(), now(), now())
    on conflict do nothing;
  end loop;
end $$;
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
  hub uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  j_base uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
  j_active uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  j_maria uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  j_dev uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  j_priya uuid := 'aaaaaaaa-0000-4000-8000-000000000005';
  p text := '/demo/rooms/';
  tz text := 'America/Detroit';
  today_local timestamp := date_trunc('day', now() at time zone 'America/Detroit');
  hour_local timestamp := date_trunc('hour', now() at time zone 'America/Detroit');
  q jsonb; w timestamptz; e timestamptz;
begin
  if auth.uid() is null or auth.uid() not in (c_alex, c_crew, c_maria, c_dev, c_priya, c_owner, c_new) then
    raise exception 'Demo account required';
  end if;
  perform pg_advisory_xact_lock(784121);
  delete from jobs where customer_id in (c_alex, c_maria, c_dev, c_priya, c_new);
  update profiles set address = null, lat = null, lng = null, home_sqft = null, home_bedrooms = null,
    home_bathrooms = null, home_flooring = '{}', baseline_job_id = null, subscription_plan = null,
    subscription_status = 'none', clean_credits = 0 where id = c_new;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true)
  on conflict (id) do update set name = excluded.name, operator = excluded.operator, address = excluded.address,
    lat = excluded.lat, lng = excluded.lng, free_radius_miles = excluded.free_radius_miles, active = true;

  update profiles set full_name = 'Alex Rivera', address = '215 N Huron St, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    clean_credits = 2, subscription_status = 'active', subscription_plan = 'plus',
    home_sqft = 1400, home_bedrooms = 3, home_bathrooms = 2, home_flooring = '{hardwood,tile}' where id = c_alex;
  update profiles set full_name = 'Jordan Lee · Sparkle Squad', address = 'Depot Town, Ypsilanti, MI', lat = 42.2462, lng = -83.6066,
    crew_radius_miles = 25, online = true where id = c_crew;
  update profiles set full_name = 'Maria Chen', address = '1020 Packard St, Ann Arbor, MI', lat = 42.2689, lng = -83.7362,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 1100, home_bedrooms = 2, home_bathrooms = 1, home_flooring = '{carpet,tile}' where id = c_maria;
  update profiles set full_name = 'Dev Patel', address = '512 Washtenaw Ave, Ypsilanti, MI', lat = 42.2508, lng = -83.6301,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 1800, home_bedrooms = 4, home_bathrooms = 2.5, home_flooring = '{vinyl}' where id = c_dev;
  update profiles set full_name = 'Priya Shah', address = '118 W Main St, Brighton, MI', lat = 42.5295, lng = -83.7802,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 2400, home_bedrooms = 4, home_bathrooms = 3, home_flooring = '{carpet,hardwood}' where id = c_priya;
  update profiles set full_name = 'BrightClean · Owner', role = 'owner', address = '410 E Cross St, Ypsilanti, MI',
    lat = 42.2459, lng = -83.6087 where id = c_owner;

  q := compute_quote('baseline_deep', 'deep', 1400, 3, 2, '{hardwood,tile}', 'moderate', 42.2437, -83.6143, null, 'plus');
  w := (today_local - interval '21 days' + interval '9 hours') at time zone tz; e := w + interval '5 hours';
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition,
    labor_hours, plan_id, quote, accepted_at, started_at, submitted_at, approved_at, completed_at, created_at)
  values (j_base, c_alex, c_crew, 'completed', 'baseline_deep', 'deep', w, e,
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Two-story house. Kitchen + living room open plan downstairs, bedroom and main bath upstairs.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143, hub, (q->>'distance_miles')::numeric,
    (q->>'clean_subtotal')::numeric, 0, 0, (q->>'deposit')::numeric, 1400, 3, 2, '{hardwood,tile}', 'moderate',
    (q->>'labor_hours')::numeric, 'plus', q, w - interval '2 days', w, e, e + interval '2 hours', e + interval '2 hours', w - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_base, 'Kitchen', 0, 'kitchen', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('kitchen','deep')) c), 'Grease on the range hood and backsplash.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_base, 'Main Bath', 1, 'bathroom', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('bathroom','deep')) c), 'Soap scum on the tub glass, grout needs scrubbing.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', p||'bathroom-clean.svg', true),
    (j_base, 'Living Room', 2, 'living', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('living','deep')) c), 'Dog hair on the couch and baseboards.', p||'living-dirty.svg', p||'living-dirty.svg', p||'living-clean.svg', true),
    (j_base, 'Bedroom', 3, 'bedroom', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('bedroom','deep')) c), 'Dust ceiling fan + under the bed.', p||'bedroom-dirty.svg', p||'bedroom-dirty.svg', p||'bedroom-clean.svg', true);
  insert into payments (job_id, customer_id, amount, kind, created_at) values
    (j_base, c_alex, (q->>'deposit')::numeric, 'deposit', w - interval '3 days'),
    (j_base, c_alex, (q->>'balance')::numeric, 'balance', e + interval '2 hours');
  update profiles set baseline_job_id = j_base where id = c_alex;

  q := compute_quote('subscription_maintenance', 'standard', 1400, 3, 2, '{hardwood,tile}', 'light', 42.2437, -83.6143, null, 'plus');
  w := (hour_local - interval '1 hour') at time zone tz; e := w + interval '3 hours';
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote,
    accepted_at, started_at, created_at)
  values (j_active, c_alex, c_crew, 'in_progress', 'subscription_maintenance', 'standard', w, e,
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Same layout as baseline. Spare key in the lockbox, code 4417. Dog (Biscuit) will be in the backyard.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143, hub, (q->>'distance_miles')::numeric,
    (q->>'clean_subtotal')::numeric, (q->>'deposit')::numeric, 1400, 3, 2, '{hardwood,tile}', 'light',
    (q->>'labor_hours')::numeric, 'plus', q, now() - interval '2 days', now() - interval '50 minutes', now() - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_active, 'Kitchen', 0, 'kitchen', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('kitchen','standard')) c), 'Counters + stovetop mainly. Dishes are done.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_active, 'Main Bath', 1, 'bathroom', '[{"label":"Toilet","done":true},{"label":"Tub / shower & glass","done":true},{"label":"Sink, vanity & mirror","done":false},{"label":"Floor","done":false}]', 'Tub and mirror.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', null, false),
    (j_active, 'Living Room', 2, 'living', room_checkpoints('living','standard'), 'Vacuum couch, the dog shed a lot this week.', p||'living-dirty.svg', null, null, false),
    (j_active, 'Bedroom', 3, 'bedroom', room_checkpoints('bedroom','standard'), 'Change sheets (clean set on the dresser).', p||'bedroom-dirty.svg', null, null, false);
  insert into payments (job_id, customer_id, amount, kind, created_at) values (j_active, c_alex, (q->>'deposit')::numeric, 'deposit', now() - interval '3 days');
  insert into messages (job_id, sender_id, content, created_at) values
    (j_active, c_crew, 'Hi Alex! Jordan here, just arrived and got the key. Starting with the kitchen.', now() - interval '52 minutes'),
    (j_active, c_alex, 'Great, thank you! Biscuit is out back.', now() - interval '48 minutes'),
    (j_active, c_crew, 'Kitchen is done, moving on to the bathroom now.', now() - interval '12 minutes');

  q := compute_quote('baseline_deep', 'deep', 1100, 2, 1, '{carpet,tile}', 'heavy', 42.2689, -83.7362, null, null);
  w := (today_local + interval '1 day 10 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, quote, created_at)
  values (j_maria, c_maria, 'open', 'baseline_deep', 'deep', w, w + interval '5 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Second-floor apartment, buzzer #2B. Street parking on Packard.', '1020 Packard St, Ann Arbor, MI', 42.2689, -83.7362, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 1100, 2, 1, '{carpet,tile}', 'heavy', (q->>'labor_hours')::numeric, q, now() - interval '2 hours');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_maria, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','deep'), 'Oven is pretty bad, sorry!', p||'kitchen-dirty.svg'),
    (j_maria, 'Bathroom', 1, 'bathroom', room_checkpoints('bathroom','deep'), 'Hard water stains on the faucet.', p||'bathroom-dirty.svg'),
    (j_maria, 'Living Room', 2, 'living', room_checkpoints('living','deep'), 'Carpet in here, please spot-treat the stain by the couch.', p||'living-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_maria, c_maria, (q->>'deposit')::numeric, 'deposit');

  q := compute_quote('baseline_deep', 'move_out', 1800, 4, 2.5, '{vinyl}', 'moderate', 42.2508, -83.6301, null, null);
  w := (today_local + interval '2 days 9 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, quote, created_at)
  values (j_dev, c_dev, 'open', 'baseline_deep', 'move_out', w, w + interval '7 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Move-out clean, unit is empty. Need the oven and fridge interiors done for the deposit check.',
    '512 Washtenaw Ave, Ypsilanti, MI', 42.2508, -83.6301, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 1800, 4, 2.5, '{vinyl}', 'moderate', (q->>'labor_hours')::numeric, q, now() - interval '30 minutes');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_dev, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','move_out'), 'Fridge + oven interiors.', p||'kitchen-dirty.svg'),
    (j_dev, 'Bathroom', 1, 'bathroom', room_checkpoints('bathroom','move_out'), 'Full scrub.', p||'bathroom-dirty.svg'),
    (j_dev, 'Bedroom 1', 2, 'bedroom', room_checkpoints('bedroom','move_out'), 'Closet shelves + window tracks.', p||'bedroom-dirty.svg'),
    (j_dev, 'Bedroom 2', 3, 'bedroom', room_checkpoints('bedroom','move_out'), 'Same as bedroom 1.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_dev, c_dev, (q->>'deposit')::numeric, 'deposit');

  q := compute_quote('baseline_deep', 'deep', 2400, 4, 3, '{carpet,hardwood}', 'moderate', 42.5295, -83.7802, null, 'essential');
  w := (today_local + interval '3 days 13 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, created_at)
  values (j_priya, c_priya, 'open', 'baseline_deep', 'deep', w, w + interval '6 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Ranch with finished basement. Two cats, they hide. Garage code at the door.',
    '118 W Main St, Brighton, MI', 42.5295, -83.7802, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 2400, 4, 3, '{carpet,hardwood}', 'moderate', (q->>'labor_hours')::numeric, 'essential', q, now() - interval '20 minutes');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_priya, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','deep'), 'Cabinet fronts are sticky.', p||'kitchen-dirty.svg'),
    (j_priya, 'Primary Bath', 1, 'bathroom', room_checkpoints('bathroom','deep'), 'Glass shower door needs descaling.', p||'bathroom-dirty.svg'),
    (j_priya, 'Family Room', 2, 'living', room_checkpoints('living','deep'), 'Cat hair everywhere.', p||'living-dirty.svg'),
    (j_priya, 'Primary Bedroom', 3, 'bedroom', room_checkpoints('bedroom','deep'), 'Ceiling fan + blinds.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_priya, c_priya, (q->>'deposit')::numeric, 'deposit');
end $$;

-- ===== 20261128000014_checkout_replay_and_rate_grants.sql =====
-- Old tabs cannot safely save a rate card without the version they edited.
-- The owner-only save_rate_card wrapper still calls this implementation as its definer.
revoke execute on function public.update_rate_card(jsonb) from public, anon, authenticated;

-- The v0.3 endpoints call the original implementations as definers. Old browser
-- clients cannot supply a checkout reference or the refund terms they saw.
revoke execute on function public.book_clean(text,text,text,double precision,double precision,integer,integer,numeric,text[],text,timestamptz,timestamptz,text,jsonb,text,text) from public, anon, authenticated;
revoke execute on function public.cancel_job(uuid,text) from public, anon, authenticated;
revoke execute on function public.book_job(text,text,text,double precision,double precision,timestamptz,timestamptz,text,jsonb,boolean,text) from public, anon, authenticated;

-- Keep retries tied to the details originally confirmed by the customer.
alter table public.jobs add column booking_request_hash bytea;

create or replace function public.confirm_clean(
  p_request_id uuid, p_expected_total numeric, p_expected_deposit numeric, p_expected_cancel_hours numeric,
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  customer uuid; booked jobs%rowtype; fingerprint bytea;
begin
  select id into customer from profiles where id = auth.uid() and role = 'customer' for update;
  if customer is null then raise exception 'Only customers can book'; end if;
  if p_request_id is null then raise exception 'Missing checkout reference'; end if;
  fingerprint := sha256(convert_to(jsonb_build_array(
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, trim_scale(p_bathrooms),
    p_flooring, p_condition, extract(epoch from p_scheduled_window), extract(epoch from p_scheduled_end),
    p_layout_notes, p_rooms, p_plan, p_card_last4, trim_scale(p_expected_total),
    trim_scale(p_expected_deposit), trim_scale(p_expected_cancel_hours)
  )::text, 'UTF8'));
  select * into booked from jobs where customer_id = customer and booking_request_id = p_request_id;
  if found then
    if booked.booking_request_hash is distinct from fingerprint then
      -- Earlier v0.3 bookings have no fingerprint. Show their receipt for verification too.
      raise exception using errcode = 'CS004', detail = booked.id::text,
        message = 'This checkout already confirmed an earlier booking. Your changes were not charged.';
    end if;
    return booked.id;
  end if;

  if p_scheduled_window is null or p_scheduled_window <= now()
     or p_scheduled_end is null or p_scheduled_end <= p_scheduled_window then
    raise exception 'Choose a new arrival window';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rooms) r
             where nullif(trim(r ->> 'room_name'), '') is null
                or nullif(trim(r ->> 'customer_photo_url'), '') is null) then
    raise exception 'Every room needs a name and an overview photo';
  end if;
  booked.id := public.book_clean(p_booking_type, p_tier, p_address, p_lat, p_lng,
    p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition, p_scheduled_window,
    p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
  update jobs set booking_request_id = p_request_id, booking_request_hash = fingerprint where id = booked.id returning * into booked;
  if booked.estimated_price is distinct from p_expected_total
     or booked.deposit_amount is distinct from p_expected_deposit
     or (booked.quote ->> 'cancel_free_hours')::numeric is distinct from p_expected_cancel_hours then
    -- Raising rolls back the job, rooms, deposit, and any redeemed credit together.
    raise exception using errcode = 'CS001', message = 'Your quote changed. Review the updated estimate before confirming.';
  end if;
  return booked.id;
end $$;

select 'part 1 done' as result;
