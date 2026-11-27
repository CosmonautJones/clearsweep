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
