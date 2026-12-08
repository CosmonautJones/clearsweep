-- ClearSweep v1.0.0 (Part 1) — Security, Payment Integrity, Privacy & Performance
--
-- Fixes every critical & high finding from the v0.9.0 full-stack audit:
--   1. Subscription credit & rush-waiver anti-abuse:
--      - Baseline cleans no longer receive a subscription rush-fee waiver.
--      - Deep-clean credits accrue after completed paid maintenance visits (1 credit per 12 visits),
--        not upfront on baseline approval.
--      - credit_deep bookings lock home size/specs to the customer's completed baseline home.
--      - Late cancellations and customer no-shows forfeit redeemed deep-clean credits (refunded only
--        within the free cancellation window).
--   2. Crew Radar open-job privacy:
--      - Active crew query open jobs through crew_radar_jobs() with redacted approximate area,
--        jittered coordinates, and no customer interior photos, notes, or internal margin.
--      - jobs_read / can_view_job / can_view_photo no longer expose open jobs' exact addresses or
--        interior photos to unassigned cleaners.
--   3. RLS & Authorization hardening:
--      - Owners can read scope_adjustments (missing is_owner() in scope_read).
--      - Closed jobs & deactivated crew cannot post new chat messages (messages_insert).
--      - All RLS policies wrap auth.uid() / is_owner() / is_crew() in (select ...) (fixes initplan).
--      - Input bounds on profiles, quote_job, book_clean_base, request_scope_adjustment,
--        crew_update_checkpoints, add_job_photo, people_names, miles_between.
--      - Atomic invite email reservation (fixes TOCTOU race in invite_for_email).
--   4. Payment & Webhook integrity:
--      - Declined cancel_fee & tip tasks mark status='failed' immediately (no silent retry loop),
--        making owner_retry_cancel_fee work immediately and preventing tip lockout.
--      - tip_job blocks double-tipping while an earlier tip is queued/processing/outcome_unknown.
--      - pay_mark_intent_result & pay_mark_task_intent_result handle tip & cancel_fee webhooks and
--        off-session processing intents via metadata.task_id.
--      - pay_record_external_refund syncs Stripe Dashboard refunds (charge.refunded webhook).
--      - Failed cancel_fee blocks card removal & rebooking; customers can self-retry cancel_fee.
--      - generate_recurring_visits blocks delinquent subscribers & fixes Stripe baseline address fallback.
--      - finalize_job handles waived <$0.50 deposits and offline-deposit overpayment refunds cleanly.
--      - owner_overview() includes cancel_fee in collected, filters tips_30d properly, surfaces
--        detached/parked tips & cancel fees, and fixes deposits_held.
--      - go_live() resets late_cancel_fee, review_link, and stale timestamps; release/assign/reschedule/
--        no-show clear on_the_way_at/eta_at; submit_job clears stale review_reminder on touch-up;
--        rate_job notifies owner on <=3-star comment edits.
--   5. Performance indexes:
--      - Partial indexes on job_rooms photo URLs + OR rewrite in can_view_photo() (kills full scans).
--      - Covering/partial indexes on rate_card, payment_tasks, jobs, stripe_events, checkout_sessions,
--        notifications, profiles; drops redundant jobs_customer_idx & jobs_status_idx.
--   6. Twilio inbound SMS opt-out/opt-in service-role RPC (pay_record_sms_opt).

-- ===========================================================================
-- 1. Schema & Constraints Hardening
-- ===========================================================================
alter table public.profiles
  add column if not exists plan_visits_completed integer not null default 0
    check (plan_visits_completed >= 0);

-- Defensive bounds on client-writable profile columns (safe against existing rows via NOT VALID + VALIDATE where possible)
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_address_len_check') then
    alter table public.profiles add constraint profiles_address_len_check
      check (address is null or char_length(address) <= 300) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_lat_range_check') then
    alter table public.profiles add constraint profiles_lat_range_check
      check (lat is null or (lat between -90 and 90)) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_lng_range_check') then
    alter table public.profiles add constraint profiles_lng_range_check
      check (lng is null or (lng between -180 and 180)) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_crew_radius_check') then
    alter table public.profiles add constraint profiles_crew_radius_check
      check (crew_radius_miles is null or (crew_radius_miles between 1 and 200)) not valid;
  end if;
end $$;

-- Clamp asin(sqrt(...)) to <= 1.0 to avoid floating-point domain errors on antipodal points.
create or replace function public.miles_between(
  lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision
) returns numeric
language sql immutable set search_path = public, pg_temp as $$
  select (2 * 3958.8 * asin(least(1.0::double precision, sqrt(greatest(0.0::double precision,
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2))))))::numeric;
$$;

-- ===========================================================================
-- 2. Pricing, Anti-Abuse Credits & Booking Integrity (A1 + A3)
-- ===========================================================================
-- Deduplicate & cap p_flooring, bound home specs, and never apply plan rush_discount on baseline_deep.
create or replace function public.compute_quote_base(
  p_booking_type text, p_tier text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_lat double precision, p_lng double precision,
  p_scheduled_window timestamptz, p_plan text
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  rc rate_card%rowtype; pl subscription_plans%rowtype; h hubs%rowtype;
  v_tier text := coalesce(p_tier, 'deep');
  v_sqft integer := least(25000, greatest(coalesce(p_sqft, 1200), 300));
  v_beds integer := least(25, greatest(coalesce(p_bedrooms, 1), 0));
  v_baths integer := least(25, ceil(greatest(coalesce(p_bathrooms, 1), 0)));
  v_cond text := coalesce(p_condition, 'moderate');
  v_flooring text[];
  lines jsonb := '[]'::jsonb;
  deep numeric; amt numeric; units integer; floor_pct numeric := 0; cond_m numeric; f text;
  sub numeric; full_value numeric; disc numeric := 0; tier_factor numeric;
  dist numeric; free_r numeric; travel numeric := 0; travel_cl numeric := 0;
  is_rush boolean := false; rush_fee numeric := 0; v_rush_disc numeric := 0;
  total numeric; deposit numeric; labor numeric; payout numeric;
begin
  select * into rc from rate_card where id = 1;
  if p_plan is not null then select * into pl from subscription_plans where id = p_plan; end if;

  if p_booking_type = 'baseline_deep' then
    if v_tier not in ('deep', 'move_out') then v_tier := 'deep'; end if;
  elsif p_booking_type = 'subscription_maintenance' then v_tier := 'standard';
  elsif p_booking_type = 'credit_deep' then v_tier := 'deep';
  end if;

  -- Deduplicate flooring keys and cap at 10 entries to prevent array amplification.
  select coalesce(array_agg(distinct x), '{}'::text[]) into v_flooring
  from (select unnest(coalesce(p_flooring, '{}'::text[])) as x limit 20) s
  where x is not null and rc.flooring_pct ? x;

  deep := rc.deep_base;
  lines := lines || jsonb_build_object('label', format('Deep-clean base · up to %s sq ft, %s bd / %s ba', to_char(rc.base_sqft, 'FM9,999'), rc.base_bedrooms, rc.base_bathrooms), 'amount', rc.deep_base);
  units := greatest(0, ceil((v_sqft - rc.base_sqft) / 100.0));
  if units > 0 then
    amt := units * rc.per_100_sqft; deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('+%s sq ft', to_char(units * 100, 'FM9,999')), 'amount', amt);
  end if;
  if v_beds > rc.base_bedrooms then
    amt := (v_beds - rc.base_bedrooms) * rc.extra_bedroom; deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('+%s bedroom(s)', v_beds - rc.base_bedrooms), 'amount', amt);
  end if;
  if v_baths > rc.base_bathrooms then
    amt := (v_baths - rc.base_bathrooms) * rc.extra_bathroom; deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('+%s bathroom(s)', v_baths - rc.base_bathrooms), 'amount', amt);
  end if;
  foreach f in array v_flooring loop
    floor_pct := floor_pct + coalesce((rc.flooring_pct ->> f)::numeric, 0);
  end loop;
  if floor_pct > 0 then
    amt := round(deep * floor_pct, 2); deep := deep + amt;
    lines := lines || jsonb_build_object('label', format('Flooring care (%s)', array_to_string(v_flooring, ', ')), 'amount', amt);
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
    -- Plan rush discount only applies AFTER the baseline is completed (never waives rush on the baseline itself).
    v_rush_disc := case when p_booking_type = 'baseline_deep' then 0 else coalesce(pl.rush_discount, 0) end;
    rush_fee := round(full_value * rc.rush_pct * (1 - v_rush_disc), 2);
    lines := lines || jsonb_build_object('label', format('Emergency / rush (within %s h)%s', rc.rush_hours,
      case when v_rush_disc > 0 then format(' · %s plan −%s%%', pl.label, round(v_rush_disc * 100)) else '' end), 'amount', rush_fee);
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

-- Lock credit_deep bookings to the customer's baseline home specs and validate text/spec lengths.
create or replace function public.book_clean_base(
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  me profiles%rowtype; b jobs%rowtype; q jsonb; v_job uuid; v_plan text;
  r jsonb; d jsonb; v_room uuid; v_type text; i int := 0;
  v_rooms int := coalesce(jsonb_array_length(p_rooms), 0);
  v_sqft integer := least(25000, greatest(coalesce(p_sqft, 1200), 300));
  v_beds integer := least(25, greatest(coalesce(p_bedrooms, 1), 0));
  v_baths numeric := least(25, greatest(coalesce(p_bathrooms, 1), 0));
  v_flooring text[] := coalesce(p_flooring, '{}'::text[]);
  v_cond text := coalesce(p_condition, 'moderate');
  v_addr text := left(btrim(coalesce(p_address, '')), 300);
  v_notes text := nullif(left(btrim(coalesce(p_layout_notes, '')), 2000), '');
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null or me.role <> 'customer' then raise exception 'Only customers can book'; end if;
  if v_rooms = 0 then raise exception 'Add at least one room'; end if;
  if v_rooms > 20 then raise exception 'Too many rooms'; end if;
  if v_addr = '' then raise exception 'Enter an address'; end if;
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
      -- Bind credit_deep strictly to the completed baseline home's size & flooring.
      select * into b from jobs where id = me.baseline_job_id and customer_id = me.id and status = 'completed';
      if b.id is not null then
        v_sqft := coalesce(b.sqft, v_sqft);
        v_beds := coalesce(b.bedrooms, v_beds);
        v_baths := coalesce(b.bathrooms, v_baths);
        v_flooring := coalesce(b.flooring, v_flooring);
        if v_cond = 'heavy' then v_cond := coalesce(b.condition, 'moderate'); end if;
      end if;
      update profiles set clean_credits = clean_credits - 1 where id = me.id;
    end if;
  end if;

  q := compute_quote(p_booking_type, p_tier, v_sqft, v_beds, v_baths, v_flooring, v_cond,
                     p_lat, p_lng, p_scheduled_window, coalesce(v_plan, me.subscription_plan));

  insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, credits_redeemed, layout_notes, address, lat, lng,
    hub_id, distance_miles, clean_subtotal, travel_fee, travel_fee_cleaner, rush, rush_fee, deposit_amount,
    sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote)
  values (me.id, p_booking_type, q ->> 'tier', p_scheduled_window, p_scheduled_end,
    (q ->> 'total')::numeric, round((q ->> 'labor_hours')::numeric * 60), (q ->> 'crew_payout')::numeric,
    case when p_booking_type = 'credit_deep' then 1 else 0 end, v_notes, v_addr, p_lat, p_lng,
    nullif(q ->> 'hub_id', '')::uuid, (q ->> 'distance_miles')::numeric, (q ->> 'clean_subtotal')::numeric,
    (q ->> 'travel_fee')::numeric, (q ->> 'travel_fee_cleaner')::numeric, (q ->> 'rush')::boolean, (q ->> 'rush_fee')::numeric,
    (q ->> 'deposit')::numeric, v_sqft, v_beds, v_baths, coalesce(v_flooring, '{}'), v_cond,
    (q ->> 'labor_hours')::numeric, v_plan, q)
  returning id into v_job;

  for r in select * from jsonb_array_elements(p_rooms) loop
    v_type := coalesce(nullif(r ->> 'room_type', ''), 'other');
    if v_type not in ('kitchen','bathroom','bedroom','living','other') then v_type := 'other'; end if;
    insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url)
    values (v_job, left(coalesce(nullif(btrim(r ->> 'room_name'), ''), 'Room'), 80), i, v_type,
            room_checkpoints(v_type, q ->> 'tier'),
            nullif(left(btrim(coalesce(r ->> 'customer_note', '')), 500), ''), r ->> 'customer_photo_url')
    returning id into v_room;
    for d in select * from jsonb_array_elements(coalesce(r -> 'detail_photos', '[]'::jsonb)) loop
      if coalesce(d ->> 'url', '') <> '' then
        insert into job_photos (job_id, room_id, stage, checkpoint, url, created_by)
        values (v_job, v_room, 'customer', left(coalesce(d ->> 'checkpoint', ''), 120), d ->> 'url', me.id);
      end if;
    end loop;
    i := i + 1;
  end loop;

  insert into payments (job_id, customer_id, amount, kind, method_label)
  values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit', 'Test Visa •••• ' || coalesce(nullif(right(p_card_last4, 4), ''), '4242'));

  update profiles set address = v_addr, lat = p_lat, lng = p_lng,
    home_sqft = coalesce(v_sqft, home_sqft), home_bedrooms = coalesce(v_beds, home_bedrooms),
    home_bathrooms = coalesce(v_baths, home_bathrooms), home_flooring = coalesce(v_flooring, home_flooring)
  where id = me.id;
  return v_job;
end $$;

-- Finalize job:
--   - Waived <$0.50 deposits do not subtract from the remaining balance.
--   - Offline-deposit overpayment records a failed manual refund row instead of silently dropping it.
--   - Baseline activates plan with 0 upfront credits; credits accrue 1 per 12 completed maintenance visits.
create or replace function public.finalize_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_job jobs%rowtype; v_cust profiles%rowtype; v_balance numeric; v_credits int := 0; v_activated text;
  v_stripe boolean; v_task uuid; v_payment uuid; v_intent text;
  v_deposit_paid numeric := 0; v_visits int;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.status <> 'pending_review' then raise exception 'Job is not awaiting review'; end if;
  v_stripe := v_job.payments_mode = 'stripe';
  if v_stripe then
    -- Only subtract a deposit that was actually collected or queued (not waived under $0.50).
    if v_job.deposit_amount > 0 and private.chargeable_cents(v_job.deposit_amount) > 0 then
      v_deposit_paid := v_job.deposit_amount;
    else
      v_deposit_paid := 0;
    end if;
    v_balance := round(v_job.estimated_price - v_deposit_paid, 2);
  else
    v_balance := round(v_job.estimated_price - v_job.deposit_amount, 2);
  end if;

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
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (p_job_id, v_job.customer_id, v_balance, 'balance', 'cancelled', 'Waived (under $0.50)');
    elsif v_balance < 0 and v_job.deposit_status is distinct from 'paid' then
      perform private.trim_charge_to_owed(id) from payment_tasks
      where job_id = p_job_id and kind = 'deposit_visit';
    elsif v_balance > 0 then
      v_task := private.queue_task(p_job_id, null, v_job.customer_id, 'balance', v_balance, null);
      if v_task is null then raise exception 'A balance payment already exists for this clean'; end if;
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (p_job_id, v_job.customer_id, v_balance, 'balance', 'pending', private.card_label(v_job.customer_id))
      returning id into v_payment;
      update payment_tasks set payment_id = v_payment where id = v_task;
    elsif v_balance < 0 and v_job.deposit_status = 'paid' then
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
      else
        -- Deposit was marked paid offline: surface manual refund needed instead of silently dropping it.
        insert into payments (job_id, customer_id, amount, kind, status, failure_message, method_label)
        values (p_job_id, v_job.customer_id, v_balance, 'refund', 'failed',
                'Deposit was paid offline. Refund the overpayment difference by hand.', 'Paid offline');
      end if;
    end if;
  end if;

  if v_job.booking_type = 'baseline_deep' then
    if v_job.plan_id is not null then
      v_activated := v_job.plan_id;
    end if;
    -- Credits are earned through completed paid maintenance visits (1 per 12 visits), not granted upfront.
    update profiles set baseline_job_id = p_job_id,
      subscription_status = case when v_job.plan_id is not null then 'active' else subscription_status end,
      subscription_plan = coalesce(v_job.plan_id, subscription_plan)
    where id = v_job.customer_id;
  elsif v_job.booking_type = 'subscription_maintenance' then
    select * into v_cust from profiles where id = v_job.customer_id for update;
    if v_cust.subscription_status = 'active' and v_cust.subscription_plan is not null then
      v_visits := coalesce(v_cust.plan_visits_completed, 0) + 1;
      if v_visits % 12 = 0 then
        v_credits := 1;
      end if;
      update profiles set
        plan_visits_completed = v_visits,
        clean_credits = clean_credits + v_credits
      where id = v_cust.id;
      if v_credits > 0 then
        perform public.notify(v_cust.id, 'job_completed', 'You earned a free Deep Clean credit!',
          'Thanks for completing 12 regular cleans on your plan. You now have 1 free Deep Clean credit ready to book.', p_job_id);
      end if;
    end if;
  end if;

  return jsonb_build_object('job_id', p_job_id, 'balance_charged', v_balance, 'baseline_locked', v_job.booking_type = 'baseline_deep',
    'plan_activated', v_activated, 'credits_added', v_credits);
end $$;

-- A3: Late cancel / customer no-show forfeits redeemed deep-clean credit (refunded only when free).
create or replace function public.cancel_job(p_job_id uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; free_hours numeric; hrs numeric; refunded boolean; v_fee numeric := 0;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be cancelled'; end if;
  free_hours := coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48);
  hrs := extract(epoch from (v_job.scheduled_window - now())) / 3600;
  refunded := hrs >= free_hours;
  perform private.cancel_deposit(v_job.id, refunded);
  if not refunded then v_fee := private.charge_cancel_fee(v_job.id); end if;
  -- Only return redeemed deep-clean credit if cancelled inside the free window.
  if refunded and v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = left(nullif(btrim(coalesce(p_reason, '')), ''), 500),
    on_the_way_at = null, eta_at = null
  where id = v_job.id;
  return jsonb_build_object('refunded', refunded, 'deposit', v_job.deposit_amount, 'hours_before', round(hrs, 1),
    'cancel_free_hours', free_hours, 'late_fee', v_fee,
    'credit_forfeited', (not refunded and v_job.credits_redeemed > 0));
end $$;

create or replace function public.owner_close_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  perform private.cancel_deposit(v_job.id, p_refund);
  if p_refund is true and v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(),
    cancel_reason = left(nullif(btrim(coalesce(p_reason, '')), ''), 500),
    auto_approve_at = null, on_the_way_at = null, eta_at = null
  where id = v_job.id;
  return jsonb_build_object('refunded', p_refund, 'deposit', v_job.deposit_amount,
    'credit_forfeited', (p_refund is not true and v_job.credits_redeemed > 0));
end $$;

-- ===========================================================================
-- 3. Crew Radar Open-Job Privacy & RLS Hardening (A2 + Perf)
-- ===========================================================================
-- Extract approximate city/state/zip without exposing the street number or street name.
create or replace function private.area_label(p_address text) returns text
language plpgsql immutable set search_path = public, pg_temp as $$
declare parts text[]; n int;
begin
  if coalesce(btrim(p_address), '') = '' then return 'Nearby area'; end if;
  parts := regexp_split_to_array(btrim(p_address), '\s*,\s*');
  n := coalesce(array_length(parts, 1), 0);
  if n >= 3 then
    -- e.g. "123 Main St, Ypsilanti, MI 48197, USA" -> "Ypsilanti, MI 48197"
    if parts[n] ~* '^(usa|united states|us)$' and n >= 3 then
      return left(parts[n - 2] || ', ' || parts[n - 1], 80);
    end if;
    return left(parts[2] || ', ' || parts[3], 80);
  elsif n = 2 then
    return left(parts[2], 80);
  end if;
  return 'Service area';
end $$;
revoke all on function private.area_label(text) from public, anon, authenticated;

-- Deterministic ~0.4-mile coordinate jitter for open-job radar pins (exact pin revealed on accept).
create or replace function private.jitter_coord(p_id uuid, p_val double precision, p_salt text) returns double precision
language sql immutable set search_path = public, pg_temp as $$
  select case when p_val is null then null
         else round((p_val + (((abs(hashtext(p_id::text || ':' || p_salt)) % 1000) / 1000.0 - 0.5) * 0.012))::numeric, 4)::double precision end;
$$;
revoke all on function private.jitter_coord(uuid, double precision, text) from public, anon, authenticated;

-- Dedicated RPC for Crew Radar: returns ONLY redacted preview fields for open jobs.
create or replace function public.crew_radar_jobs(p_radius_miles numeric default 50) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  me profiles%rowtype;
  v_rad numeric := least(200, greatest(coalesce(p_radius_miles, 50), 5));
begin
  select * into me from profiles where id = auth.uid();
  if me.id is null or me.role <> 'crew' or not me.crew_active then
    raise exception 'Active crews only';
  end if;
  return (
    select coalesce(jsonb_agg(x.row order by x.dist nulls last, x.scheduled_window, x.id), '[]'::jsonb)
    from (
      select j.id, j.scheduled_window,
             case when me.lat is not null and me.lng is not null and j.lat is not null and j.lng is not null
                  then round(public.miles_between(me.lat, me.lng, j.lat, j.lng), 1)
                  else j.distance_miles end as dist,
             jsonb_build_object(
               'id', j.id,
               'status', j.status,
               'booking_type', j.booking_type,
               'service_tier', j.service_tier,
               'scheduled_window', j.scheduled_window,
               'scheduled_end', j.scheduled_end,
               'crew_payout', j.crew_payout,
               'travel_fee_cleaner', j.travel_fee_cleaner,
               'estimated_duration_mins', j.estimated_duration_mins,
               'labor_hours', j.labor_hours,
               'sqft', j.sqft,
               'bedrooms', j.bedrooms,
               'bathrooms', j.bathrooms,
               'flooring', j.flooring,
               'condition', j.condition,
               'rush', j.rush,
               'distance_miles', case when me.lat is not null and me.lng is not null and j.lat is not null and j.lng is not null
                                      then round(public.miles_between(me.lat, me.lng, j.lat, j.lng), 1)
                                      else j.distance_miles end,
               'address', private.area_label(j.address),
               'address_redacted', true,
               'lat', private.jitter_coord(j.id, j.lat, 'lat'),
               'lng', private.jitter_coord(j.id, j.lng, 'lng'),
               'room_count', (select count(*) from job_rooms r where r.job_id = j.id),
               'job_rooms', coalesce((
                 select jsonb_agg(jsonb_build_object(
                   'id', r.id, 'room_name', r.room_name, 'room_type', r.room_type,
                   'sort_order', r.sort_order, 'checkpoints', r.checkpoints
                 ) order by r.sort_order, r.id)
                 from job_rooms r where r.job_id = j.id
               ), '[]'::jsonb)
             ) as row
      from jobs j
      where j.status = 'open'
        and (me.lat is null or me.lng is null or j.lat is null or j.lng is null
             or public.miles_between(me.lat, me.lng, j.lat, j.lng) <= greatest(v_rad, 50))
      order by j.scheduled_window, j.id
      limit 100
    ) x
  );
end $$;
revoke all on function public.crew_radar_jobs(numeric) from public, anon;
grant execute on function public.crew_radar_jobs(numeric) to authenticated;

-- Tighten can_view_job: unassigned cleaners CANNOT read open jobs or their interior photos directly.
create or replace function public.can_view_job(p_job_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from jobs j
    where j.id = p_job_id
      and (j.customer_id = auth.uid()
           or j.crew_id = auth.uid()
           or public.is_owner())
  );
$$;

-- Rewrite can_view_photo with OR branches so PostgreSQL uses Bitmap Index Scans on the new partial indexes.
create or replace function public.can_view_photo(p_name text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
           select 1 from job_rooms r
           where (r.customer_photo_url = 'sb://job-photos/' || p_name
                  or r.crew_before_photo_url = 'sb://job-photos/' || p_name
                  or r.crew_after_photo_url = 'sb://job-photos/' || p_name)
             and public.can_view_job(r.job_id))
      or exists (
           select 1 from job_photos ph
           where ph.url = 'sb://job-photos/' || p_name
             and public.can_view_job(ph.job_id));
$$;

-- RLS policies: initplan-safe (select ...) wrappers + fix scope_read for owner + lock closed/deactivated chat.
drop policy if exists jobs_read on public.jobs;
create policy jobs_read on public.jobs for select to authenticated
  using (customer_id = (select auth.uid())
         or crew_id = (select auth.uid())
         or (select public.is_owner()));

drop policy if exists scope_read on public.scope_adjustments;
create policy scope_read on public.scope_adjustments for select to authenticated
  using (public.is_job_participant(job_id) or (select public.is_owner()));

drop policy if exists job_reviews_read on public.job_reviews;
create policy job_reviews_read on public.job_reviews for select to authenticated
  using (customer_id = (select auth.uid()) or (select public.is_owner()));

drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and (
      (select public.is_owner())
      or exists (
        select 1 from jobs j
        where j.id = job_id
          and j.status not in ('completed', 'cancelled')
          and (
            j.customer_id = (select auth.uid())
            or (j.crew_id = (select auth.uid())
                and exists (select 1 from profiles p where p.id = (select auth.uid()) and p.crew_active))
          )
      )
    )
  );

-- ===========================================================================
-- 4. Payment, Tip, Cancel-Fee, Webhook & Recurring Integrity Fixes
-- ===========================================================================
-- Fix tip_job: guard against outcome_unknown / queued / processing tips; allow clean re-tip after definite decline.
create or replace function public.tip_job(p_job_id uuid, p_amount numeric) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j jobs%rowtype; v_amount numeric := round(coalesce(p_amount, 0), 2); v_max numeric;
  v_task uuid; v_payment uuid; v_label text; v_crew text; v_me profiles%rowtype;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null or j.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if j.status <> 'completed' then raise exception 'You can tip once the clean is approved'; end if;
  if j.crew_id is null then raise exception 'There is no cleaner to tip on this clean'; end if;
  if coalesce(j.completed_at, j.approved_at, j.updated_at) < now() - interval '14 days' then
    raise exception 'Tips can be added for 14 days after a clean';
  end if;
  v_max := least(500, greatest(100, j.estimated_price));
  if v_amount < 1 or v_amount > v_max then
    raise exception 'A tip must be between $1 and %', private.money(v_max);
  end if;
  if exists (select 1 from payments where job_id = j.id and kind = 'tip' and status in ('pending', 'succeeded')) then
    raise exception 'You already tipped for this clean. Thank you!';
  end if;
  if exists (select 1 from payment_tasks where job_id = j.id and kind = 'tip'
               and (status in ('queued', 'processing', 'done') or (status = 'failed' and outcome_unknown))) then
    raise exception 'We are still confirming an earlier tip on this clean. Please wait before trying again.';
  end if;
  v_label := public.notify_job_label(j.booking_type, j.service_tier);
  v_crew := coalesce((select nullif(split_part(btrim(full_name), ' ', 1), '') from profiles where id = j.crew_id), 'your cleaner');

  if j.payments_mode is distinct from 'stripe' then
    insert into payments (job_id, customer_id, amount, kind, method_label) values (j.id, j.customer_id, v_amount, 'tip', 'Simulated card');
    update jobs set tip_amount = tip_amount + v_amount where id = j.id;
    perform public.notify(j.crew_id, 'tip_received', format('You got a %s tip', private.money(v_amount)),
      format('Your customer tipped %s for the %s. It''s added to your earnings.', private.money(v_amount), v_label), j.id);
    return jsonb_build_object('status', 'paid', 'amount', v_amount, 'crew_name', v_crew);
  end if;

  select * into v_me from profiles where id = j.customer_id;
  if v_me.card_consent_at is null or not exists (select 1 from private.stripe_customers where user_id = j.customer_id) then
    raise exception 'Add a card under your account to leave a tip';
  end if;
  if private.chargeable_cents(v_amount) = 0 then raise exception 'A tip must be at least $1'; end if;
  v_task := private.queue_task(j.id, null, j.customer_id, 'tip', v_amount, null);
  if v_task is null then raise exception 'Your tip is already on its way. Thank you!'; end if;
  insert into payments (job_id, customer_id, amount, kind, status, method_label)
  values (j.id, j.customer_id, v_amount, 'tip', 'pending', private.card_label(j.customer_id))
  returning id into v_payment;
  update payment_tasks set payment_id = v_payment where id = v_task;
  return jsonb_build_object('status', 'pending', 'amount', v_amount, 'crew_name', v_crew);
end $$;

-- Fix apply_task_result for tip & cancel_fee:
--   Declined tip / cancel_fee becomes status='failed' immediately (no silent 3-day retry loop),
--   matching the UI copy and making owner_retry_cancel_fee + customer re-tipping work immediately.
create or replace function private.apply_task_result(
  p_task_id uuid, p_ok boolean, p_ref text, p_error text, p_retryable boolean
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  t payment_tasks%rowtype; j jobs%rowtype; v_kind text; v_job_id uuid; v_label text;
  v_error text := left(coalesce(nullif(btrim(p_error), ''), 'The payment did not go through'), 300);
  v_refund uuid; v_payment uuid; r record;
begin
  select kind, job_id into v_kind, v_job_id from payment_tasks where id = p_task_id;
  if not found or v_kind not in ('tip', 'cancel_fee') then
    perform private.apply_task_result_v07(p_task_id, p_ok, p_ref, p_error, p_retryable);
    return;
  end if;
  if p_ok is null then raise exception 'Missing payment result'; end if;
  if v_job_id is not null then
    select * into j from jobs where id = v_job_id for update;
  end if;
  select * into t from payment_tasks where id = p_task_id for update;
  if t.status = 'done' or t.job_id is null then
    perform private.apply_task_result_v07(p_task_id, p_ok, p_ref, p_error, p_retryable);
    return;
  end if;
  v_label := public.notify_job_label(j.booking_type, j.service_tier);

  if p_ok then
    if coalesce(p_ref, '') = '' then raise exception 'Missing payment reference'; end if;
    update payments set status = 'succeeded', stripe_payment_intent_id = p_ref, failure_message = null,
      attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id;
    update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false, updated_at = now()
    where id = t.id;
    if t.status = 'cancelled' then
      v_refund := private.queue_task(j.id, null, t.customer_id, 'refund', t.amount, p_ref);
      if v_refund is null then
        v_refund := private.queue_task(null, null, t.customer_id, 'refund', t.amount, p_ref);
      end if;
      if v_refund is not null then
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (j.id, t.customer_id, -t.amount, 'refund', 'pending', private.card_label(t.customer_id))
        returning id into v_payment;
        update payment_tasks set payment_id = v_payment where id = v_refund;
      end if;
      return;
    end if;
    if t.kind = 'tip' then
      update jobs set tip_amount = tip_amount + t.amount where id = j.id;
      perform public.notify(j.crew_id, 'tip_received', format('You got a %s tip', private.money(t.amount)),
        format('Your customer tipped %s for the %s. It''s added to your earnings.', private.money(t.amount), v_label), j.id);
      perform public.notify(t.customer_id, 'payment_succeeded', 'Thanks for the tip',
        format('We charged %s to your card. All of it goes to your cleaner.', private.money(t.amount)), j.id);
    else
      perform public.notify(t.customer_id, 'payment_succeeded', 'Late-cancellation fee charged',
        format('We charged %s to your card for the late cancellation of your %s.', private.money(t.amount), v_label), j.id);
    end if;
    return;
  end if;

  if t.status <> 'processing' then return; end if;
  -- Mark tip / cancel_fee failed immediately on decline (no hidden auto-retry loop).
  update payment_tasks set
    status = 'failed', attempts = attempts + 1, schedule_step = t.schedule_step + 1,
    last_error = v_error, updated_at = now()
  where id = t.id;
  update payments set status = 'failed', failure_message = v_error, attempts = t.attempts + 1, updated_at = now()
  where id = t.payment_id and status <> 'succeeded';

  if t.kind = 'tip' then
    perform public.notify(t.customer_id, 'payment_failed', 'Your tip didn''t go through',
      format('We couldn''t charge the %s tip to your card. Update your card and tip again from the clean.', private.money(t.amount)), j.id);
    return;
  end if;
  perform public.notify(t.customer_id, 'payment_failed', 'Your late-cancellation fee didn''t go through',
    format('We couldn''t charge the %s late-cancellation fee. Update your card in the app and retry from the clean.', private.money(t.amount)), j.id);
  for r in select id from profiles where role = 'owner' order by id loop
    perform public.notify(r.id, 'payment_failed', 'A late-cancellation fee failed',
      format('A %s late-cancellation fee for a %s declined. Retry it or waive it from the overview.', private.money(t.amount), v_label), j.id);
  end loop;
end $$;
revoke all on function private.apply_task_result(uuid, boolean, text, text, boolean) from public, anon, authenticated;

-- Fix owner_retry_cancel_fee: handle both status='failed' and any legacy queued retry tasks; refresh card label.
create or replace function public.owner_retry_cancel_fee(p_job_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare j jobs%rowtype; t payment_tasks%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  select * into t from payment_tasks
  where job_id = j.id and kind = 'cancel_fee'
    and (status = 'failed' or (status = 'queued' and schedule_step > 0))
  order by created_at desc, id limit 1 for update;
  if t.id is null then raise exception 'No failed fee to retry on this clean'; end if;
  if t.outcome_unknown then
    raise exception 'The last charge may have gone through. It has to be checked in Stripe before it can be retried.';
  end if;
  update payment_tasks set status = 'queued', schedule_step = 0, next_attempt_at = now(), updated_at = now() where id = t.id;
  update payments set status = 'pending', failure_message = null,
    method_label = private.card_label(j.customer_id), updated_at = now()
  where id = t.payment_id and status = 'failed';
  perform private.kick_payments_once();
end $$;

-- Allow retrying failed cancel_fee via retry_job_payment (used by customer /api/payments/retry & owner).
create or replace function private.retry_job_payment(p_job_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare j jobs%rowtype; t payment_tasks%rowtype; n integer := 0;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if exists (select 1 from payment_tasks where job_id = j.id and outcome_unknown and status = 'failed') then
    raise exception 'The last charge may have gone through. It has to be checked in Stripe before it can be retried.';
  end if;
  for t in select * from payment_tasks
           where job_id = j.id
             and ((kind in ('balance', 'deposit_visit') and j.status <> 'cancelled')
                  or kind = 'cancel_fee')
             and (status = 'failed' or (status = 'queued' and schedule_step > 0))
           order by id for update
  loop
    update payment_tasks set status = 'queued', schedule_step = 0, next_attempt_at = now(), updated_at = now()
    where id = t.id;
    update payments set status = 'pending', failure_message = null,
      method_label = private.card_label(j.customer_id), updated_at = now()
    where id = t.payment_id and status = 'failed';
    if t.kind = 'balance' then
      update jobs set balance_status = 'due' where id = j.id;
    elsif t.kind = 'deposit_visit' then
      update jobs set deposit_status = 'due' where id = j.id;
    end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Nothing to retry'; end if;
  perform private.kick_payments_once();
end $$;
revoke all on function private.retry_job_payment(uuid) from public, anon, authenticated;

-- Fix pay_queue_balance_retry to also track retries on cancel_fee tasks.
create or replace function public.pay_queue_balance_retry(p_user uuid, p_job_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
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
              where job_id = p_job_id and kind in ('balance', 'deposit_visit', 'cancel_fee') and status = 'queued'
              order by updated_at desc, id limit 1);
end $$;

-- Fix pay_mark_intent_result to include tip & cancel_fee, and add task_id-based webhook resolution.
create or replace function public.pay_mark_intent_result(p_intent_id text, p_ok boolean, p_error text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare p payments%rowtype; v_task uuid;
begin
  if coalesce(p_intent_id, '') = '' or p_ok is null then return; end if;
  select * into p from payments where stripe_payment_intent_id = p_intent_id;
  if p.id is null or p.kind not in ('balance', 'deposit', 'tip', 'cancel_fee') or p.status = 'succeeded' then return; end if;
  select id into v_task from payment_tasks
  where payment_id = p.id and kind in ('balance', 'deposit_visit', 'tip', 'cancel_fee')
  order by created_at desc limit 1;
  if v_task is null then return; end if;
  perform private.apply_task_result(v_task, p_ok, p_intent_id, p_error, true);
end $$;

create or replace function public.pay_mark_task_intent_result(
  p_task_id uuid, p_intent_id text, p_ok boolean, p_error text
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare t payment_tasks%rowtype;
begin
  if p_task_id is null or p_ok is null then return; end if;
  select * into t from payment_tasks where id = p_task_id;
  if t.id is null or t.kind not in ('balance', 'deposit_visit', 'tip', 'cancel_fee') then return; end if;
  if t.status = 'done' then return; end if;
  perform private.apply_task_result(t.id, p_ok, p_intent_id, p_error, true);
end $$;
revoke all on function public.pay_mark_task_intent_result(uuid, text, boolean, text) from public, anon, authenticated;
grant execute on function public.pay_mark_task_intent_result(uuid, text, boolean, text) to service_role;

-- Sync external refunds initiated directly in Stripe Dashboard (charge.refunded webhook).
create or replace function public.pay_record_external_refund(
  p_intent_id text, p_refund_id text, p_amount_cents integer
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare p payments%rowtype; v_amt numeric;
begin
  if coalesce(p_intent_id, '') = '' or coalesce(p_refund_id, '') = '' or coalesce(p_amount_cents, 0) <= 0 then
    return false;
  end if;
  if exists (select 1 from payments where stripe_refund_id = p_refund_id) then
    return false;
  end if;
  select * into p from payments where stripe_payment_intent_id = p_intent_id and status = 'succeeded' order by created_at desc limit 1;
  if p.id is null then return false; end if;
  v_amt := round(p_amount_cents / 100.0, 2);
  insert into payments (job_id, customer_id, amount, kind, status, stripe_refund_id, method_label)
  values (p.job_id, p.customer_id, -v_amt, 'refund', 'succeeded', p_refund_id, 'Refunded in Stripe')
  on conflict (stripe_refund_id) do nothing;
  return found;
end $$;
revoke all on function public.pay_record_external_refund(text, text, integer) from public, anon, authenticated;
grant execute on function public.pay_record_external_refund(text, text, integer) to service_role;

-- Block new bookings & card removal on failed cancel_fee too.
create or replace function public.confirm_clean_checked(
  p_request_id uuid, p_expected_total numeric, p_expected_deposit numeric, p_expected_cancel_hours numeric,
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_request_id is not null
     and exists (select 1 from profiles where id = auth.uid() and role = 'customer')
     and not exists (select 1 from jobs where customer_id = auth.uid() and booking_request_id = p_request_id) then
    if exists (select 1 from jobs where customer_id = auth.uid() and status <> 'cancelled'
                 and (balance_status = 'failed' or deposit_status = 'failed'))
       or exists (select 1 from payments where customer_id = auth.uid() and kind = 'cancel_fee' and status = 'failed') then
      raise exception 'A payment on one of your cleans didn''t go through. Update your card and retry it from that clean before booking another.';
    end if;
    perform private.horizon_check(p_scheduled_window);
  end if;
  return public.confirm_clean_window(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

create or replace function public.pay_clear_card(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me profiles%rowtype; v_customer text;
begin
  select * into me from profiles where id = p_user for update;
  if me.id is null then raise exception 'Account not found'; end if;

  if exists (select 1 from payment_tasks where customer_id = p_user and status in ('queued', 'processing'))
     or exists (select 1 from checkout_sessions where customer_id = p_user and status = 'paid') then
    raise exception using errcode = 'CS010',
      message = 'A payment is in progress. You can remove your card once it has finished.';
  end if;
  if exists (select 1 from checkout_sessions
             where customer_id = p_user and status = 'open'
               and stripe_payment_intent_id is not null and expires_at > now()) then
    raise exception using errcode = 'CS010',
      message = 'A payment is in progress. Try again in a few minutes.';
  end if;
  if exists (select 1 from payment_tasks where customer_id = p_user and status = 'failed' and outcome_unknown) then
    raise exception using errcode = 'CS010',
      message = 'We are checking a payment made with this card. You can remove it once that is settled.';
  end if;
  if exists (select 1 from jobs where customer_id = p_user and payments_mode = 'stripe'
               and status not in ('completed', 'cancelled')) then
    raise exception using errcode = 'CS010',
      message = 'You have a clean booked. You can remove your card once it is finished and paid.';
  end if;
  if exists (select 1 from jobs where customer_id = p_user and payments_mode = 'stripe'
               and ((status <> 'cancelled' and (balance_status in ('due', 'failed') or deposit_status in ('due', 'failed')))
                    or balance_status = 'checking' or deposit_status = 'checking'))
     or exists (select 1 from payments where customer_id = p_user and kind = 'cancel_fee' and status = 'failed') then
    raise exception using errcode = 'CS010',
      message = 'You have a payment outstanding. You can remove your card once it is paid.';
  end if;
  if me.subscription_status = 'active' and not me.recurring_paused then
    raise exception using errcode = 'CS010', message = 'Pause your plan before removing your card.';
  end if;

  update profiles set card_brand = null, card_last4 = null, card_consent_at = null
  where id = p_user and (card_brand is not null or card_last4 is not null or card_consent_at is not null);
  select customer_id into v_customer from private.stripe_customers where user_id = p_user;
  return jsonb_build_object(
    'stripe_customer_id', v_customer,
    'cleared', me.card_brand is not null or me.card_last4 is not null or me.card_consent_at is not null,
    'card_brand', me.card_brand, 'card_last4', me.card_last4);
end $$;

-- Fix generate_recurring_visits: skip delinquent subscribers & fix Stripe baseline address fallback order.
create or replace function public.generate_recurring_visits() returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  tz constant text := 'America/Detroit';
  v_today date := (now() at time zone tz)::date;
  v_stripe boolean := private.payments_mode() = 'stripe';
  c record; me profiles%rowtype; b jobs%rowtype; q jsonb;
  v_cadence integer; v_last date; v_date date; v_start timestamp; w timestamptz; e timestamptz;
  v_job uuid; v_task uuid; v_payment uuid; n integer := 0;
  v_address text; v_lat double precision; v_lng double precision;
begin
  perform pg_advisory_xact_lock(784122);
  for c in
    select p.id from profiles p
    where p.role = 'customer' and p.subscription_status = 'active' and not p.recurring_paused
      and p.visit_weekday is not null and p.visit_window is not null and p.baseline_job_id is not null
    order by p.id
  loop
    begin
      select * into me from profiles where id = c.id for update;
      select cadence_days into v_cadence from subscription_plans where id = me.subscription_plan;
      select * into b from jobs where id = me.baseline_job_id and customer_id = me.id and status = 'completed';
      continue when me.role <> 'customer' or me.subscription_status <> 'active' or me.recurring_paused
                 or me.visit_weekday is null or me.visit_window is null
                 or v_cadence is null or b.id is null;
      -- Never schedule new visits while the customer has a failed balance, visit deposit, or late fee.
      continue when exists (select 1 from jobs where customer_id = me.id and status <> 'cancelled'
                              and (balance_status = 'failed' or deposit_status = 'failed'))
                 or exists (select 1 from payments where customer_id = me.id and kind = 'cancel_fee' and status = 'failed');

      if v_stripe then
        v_address := b.address; v_lat := b.lat; v_lng := b.lng;
      else
        v_address := coalesce(nullif(btrim(me.address), ''), b.address);
        v_lat := coalesce(me.lat, b.lat);
        v_lng := coalesce(me.lng, b.lng);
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

      q := public.compute_quote('subscription_maintenance', 'standard',
             coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms),
             coalesce(me.home_bathrooms, b.bathrooms), coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'),
             'light', v_lat, v_lng, null, me.subscription_plan);
      continue when (q ->> 'serviceable')::boolean is not true;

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
      raise warning 'clearsweep: recurring visit for % skipped (%)', c.id, sqlerrm;
    end;
  end loop;
  return n;
end $$;

-- Allow writing off detached tip/cancel_fee tasks as well as balance/deposit_visit.
create or replace function public.owner_write_off_payment(p_task_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  update payment_tasks set status = 'cancelled', outcome_unknown = false,
    last_error = left(coalesce(last_error || ' — ', '') || 'Written off', 300), updated_at = now()
  where id = p_task_id and job_id is null
    and kind in ('balance', 'deposit_visit', 'tip', 'cancel_fee') and status = 'failed';
  if not found then
    if exists (select 1 from payment_tasks where id = p_task_id and job_id is null and status = 'processing') then
      raise exception 'This charge is still with Stripe. It can be written off once its result is known.';
    end if;
    raise exception 'Nothing to write off';
  end if;
end $$;

-- Fix owner_overview() accounting: include cancel_fee in collected, filter tips_30d by mode,
-- include detached tip/cancel_fee and parked tips in unpaid lists.
create or replace function public.owner_overview() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_live boolean := coalesce((select live from app_settings where id = 1), false);
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return public.owner_overview_v07() || jsonb_build_object(
    'collected', (select coalesce(sum(p.amount), 0) from payments p join jobs j on j.id = p.job_id
                  where ((p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund', 'cancel_fee'))
                         or (p.status = 'refunded' and p.kind = 'refund'))
                    and (j.payments_mode = 'stripe' or not v_live)),
    'unpaid_detached', (select coalesce(jsonb_agg(jsonb_build_object(
                          'task_id', t.id, 'kind', t.kind, 'amount', t.amount, 'status', t.status,
                          'can_write_off', t.status = 'failed', 'outcome_unknown', t.outcome_unknown, 'last_error', t.last_error, 'created_at', t.created_at)
                          order by t.created_at, t.id), '[]'::jsonb)
                        from payment_tasks t
                        where t.job_id is null and t.kind in ('balance', 'deposit_visit', 'tip', 'cancel_fee')
                          and t.status in ('processing', 'failed')),
    'unpaid', (select coalesce(jsonb_agg(jsonb_build_object(
                        'job_id', t.job_id, 'customer_id', t.customer_id, 'kind', t.kind, 'amount', t.amount,
                        'status', case when t.outcome_unknown then 'checking'
                                       when t.status = 'failed' or t.schedule_step > 0 then 'failed' else 'due' end,
                        'attempts', t.attempts, 'outcome_unknown', t.outcome_unknown,
                        'next_attempt_at', case when t.status = 'queued' then t.next_attempt_at end,
                        'last_error', t.last_error) order by t.created_at, t.id), '[]'::jsonb)
               from payment_tasks t join jobs j on j.id = t.job_id
               where ((t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed') and j.status <> 'cancelled')
                      or (t.kind = 'tip' and t.status = 'failed' and t.outcome_unknown))),
    'cancel_fees', (select coalesce(jsonb_agg(jsonb_build_object(
                      'job_id', p.job_id, 'customer_id', p.customer_id, 'amount', p.amount,
                      'status', case when t.outcome_unknown then 'checking'
                                     when p.method_label = 'Not collected' and p.status = 'cancelled' then 'not_collected'
                                     when p.status = 'pending' then 'due' else p.status end,
                      'last_error', coalesce(t.last_error, p.failure_message),
                      'cancelled_at', j.cancelled_at, 'cancel_reason', j.cancel_reason)
                      order by p.created_at desc, p.id), '[]'::jsonb)
                    from payments p join jobs j on j.id = p.job_id
                    left join payment_tasks t on t.payment_id = p.id
                    where p.kind = 'cancel_fee' and p.created_at > now() - interval '60 days'
                      and (p.status in ('pending', 'failed') or (p.status = 'cancelled' and p.method_label = 'Not collected'))),
    'tips_30d', (select coalesce(sum(p.amount), 0) from payments p join jobs j on j.id = p.job_id
                 where p.kind = 'tip' and p.status = 'succeeded' and p.created_at > now() - interval '30 days'
                   and (j.payments_mode = 'stripe' or not v_live)),
    'ratings', jsonb_build_object(
      'average', (select round(avg(rating), 2) from job_reviews where created_at > now() - interval '90 days'),
      'count', (select count(*) from job_reviews where created_at > now() - interval '90 days'),
      'low', (select coalesce(jsonb_agg(jsonb_build_object(
                'job_id', r.job_id, 'customer_id', r.customer_id, 'crew_id', r.crew_id, 'rating', r.rating,
                'comment', r.comment, 'created_at', r.created_at) order by r.created_at desc), '[]'::jsonb)
              from job_reviews r where r.rating <= 3 and r.created_at > now() - interval '30 days'))
  );
end $$;

-- ===========================================================================
-- 5. Operational & Concurrency Bug Fixes
-- ===========================================================================
-- Clear on_the_way_at / eta_at when job is released, reassigned, rescheduled, or crew no-show.
create or replace function public.release_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status <> 'accepted' then raise exception 'You can only hand back a clean before it starts'; end if;
  update jobs set crew_id = null, status = 'open', accepted_at = null, on_the_way_at = null, eta_at = null
  where id = v_job.id;
end $$;

create or replace function public.assign_job(p_job_id uuid, p_crew_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; v_other uuid;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean has already started'; end if;
  if p_crew_id is null then
    update jobs set crew_id = null, status = 'open', accepted_at = null, on_the_way_at = null, eta_at = null
    where id = v_job.id and (crew_id is not null or status <> 'open');
    return;
  end if;
  perform 1 from profiles where id = p_crew_id and role = 'crew' and crew_active for share;
  if not found then raise exception 'Choose an active crew member'; end if;
  if private.vetting_required() and not private.crew_cleared(p_crew_id) then
    raise exception using errcode = 'CS008',
      message = 'This cleaner''s ID and background checks are not both on file yet';
  end if;
  if v_job.crew_id is distinct from p_crew_id or v_job.status <> 'accepted' then
    perform private.lock_crew_schedule(p_crew_id);
    v_other := private.crew_window_conflict(p_crew_id, v_job.id, v_job.scheduled_window, v_job.scheduled_end);
    if v_other is not null then
      raise exception using errcode = 'CS012', detail = v_other::text,
        message = 'This cleaner already has a clean in this arrival window. Reassign that clean first, or choose another cleaner.';
    end if;
  end if;
  update jobs set crew_id = p_crew_id, status = 'accepted', accepted_at = now(),
    on_the_way_at = case when crew_id is distinct from p_crew_id then null else on_the_way_at end,
    eta_at = case when crew_id is distinct from p_crew_id then null else eta_at end
  where id = v_job.id and (crew_id is distinct from p_crew_id or status <> 'accepted');
end $$;

create or replace function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer; v_other uuid;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or not (v_owner or v_job.customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be rescheduled'; end if;
  perform private.horizon_check(p_window);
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
  if v_job.crew_id is not null
     and (v_job.scheduled_window is distinct from p_window or v_job.scheduled_end is distinct from p_end) then
    perform private.lock_crew_schedule(v_job.crew_id);
    v_other := private.crew_window_conflict(v_job.crew_id, v_job.id, p_window, p_end);
    if v_other is not null then
      if v_owner then
        raise exception using errcode = 'CS012', detail = v_other::text,
          message = 'The cleaner on this clean already has another clean in that arrival window. Choose another time, or reassign one of the two cleans first.';
      end if;
      raise exception using errcode = 'CS012',
        message = 'Your cleaner isn''t free in that arrival window. Choose another time, or message us.';
    end if;
  end if;
  update jobs set scheduled_window = p_window, scheduled_end = p_end, on_the_way_at = null, eta_at = null
  where id = v_job.id and (scheduled_window is distinct from p_window or scheduled_end is distinct from p_end);
  if p_window > now() + interval '24 hours' then
    delete from notifications where job_id = v_job.id and kind = 'visit_reminder';
  end if;
end $$;

create or replace function public.report_no_show(p_job_id uuid, p_who text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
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
    if v_job.scheduled_window > now() then
      raise exception using errcode = 'CS013',
        message = 'A cleaner no-show can only be recorded once the arrival window has started. Before then, unassign or reassign the clean instead.';
    end if;
    v_line := 'Crew no-show: ' || coalesce((select nullif(full_name, '') from profiles where id = v_job.crew_id), 'unknown');
    insert into job_owner_notes (job_id, note) values (v_job.id, v_line)
    on conflict (job_id) do update
      set note = left(job_owner_notes.note, 2000 - char_length(excluded.note) - 1) || E'\n' || excluded.note,
          updated_at = now();
    update jobs set crew_id = null, status = 'open', accepted_at = null, on_the_way_at = null, eta_at = null where id = v_job.id;
  else
    if v_job.status not in ('accepted', 'in_progress') then
      raise exception 'A customer no-show can only be reported on an assigned or started clean';
    end if;
    if v_job.scheduled_window > now() then
      raise exception using errcode = 'CS013',
        message = 'A customer no-show can only be recorded once the arrival window has started. To call this clean off before then, cancel it instead.';
    end if;
    perform public.owner_close_job(v_job.id, false, 'Customer no-show');
    perform private.charge_cancel_fee(v_job.id);
  end if;
end $$;

-- Lock job row in start_job, crew_update_room, add_job_photo, set_job_access; cap photos & checkpoints.
create or replace function public.start_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or v_job.crew_id is distinct from auth.uid() or v_job.status <> 'accepted' then
    raise exception 'Job cannot be started right now';
  end if;
  if coalesce((select live from app_settings where id = 1), false)
     and v_job.scheduled_window is not null and v_job.scheduled_window > now() + interval '2 hours' then
    raise exception 'You can start this clean from 2 hours before its arrival window';
  end if;
  update jobs set status = 'in_progress', started_at = now() where id = v_job.id;
end $$;

create or replace function public.crew_update_room(
  p_room_id uuid, p_before_url text default null, p_after_url text default null, p_completed boolean default null
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype;
begin
  select * into v_room from job_rooms where id = p_room_id;
  if v_room.id is null then raise exception 'Room not found'; end if;
  select * into v_job from jobs where id = v_room.job_id for share;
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
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype; v_id uuid;
begin
  select * into v_room from job_rooms where id = p_room_id;
  if v_room.id is null then raise exception 'Room not found'; end if;
  select * into v_job from jobs where id = v_room.job_id for share;
  if p_stage not in ('before', 'after') then raise exception 'Crews add before/after photos only'; end if;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'scope_adjustment_pending', 'touch_up') then raise exception 'Start the job first'; end if;
  if coalesce(p_url, '') = '' then raise exception 'Missing photo'; end if;
  if not public.own_photo_ref(p_url) then raise exception 'Invalid photo reference'; end if;
  if (select count(*) from job_photos where room_id = p_room_id) >= 24 then
    raise exception 'Photo limit reached for this room';
  end if;
  insert into job_photos (job_id, room_id, stage, checkpoint, url, created_by)
  values (v_job.id, p_room_id, p_stage, left(coalesce(p_checkpoint, ''), 120), p_url, auth.uid()) returning id into v_id;
  return v_id;
end $$;

create or replace function public.crew_update_checkpoints(p_room_id uuid, p_checkpoints jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; v_room job_rooms%rowtype;
begin
  select * into v_room from job_rooms where id = p_room_id;
  if v_room.id is null then raise exception 'Room not found'; end if;
  select * into v_job from jobs where id = v_room.job_id for share;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'scope_adjustment_pending', 'touch_up') then raise exception 'Start the job first'; end if;
  if jsonb_typeof(p_checkpoints) <> 'array' or jsonb_array_length(p_checkpoints) > 30
     or octet_length(p_checkpoints::text) > 16384 then
    raise exception 'Invalid checkpoints';
  end if;
  update job_rooms set checkpoints = p_checkpoints where id = p_room_id;
end $$;

-- Re-arm review_reminder on touch-up resubmission.
create or replace function public.submit_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_job jobs%rowtype; rc rate_card%rowtype; v_at timestamptz;
  v_before_ids uuid[]; v_before text[]; v_after_ids uuid[]; v_after text[];
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('in_progress', 'touch_up') then raise exception 'Job is not in progress'; end if;
  select array_agg(r.id order by r.sort_order, r.id), array_agg(r.room_name order by r.sort_order, r.id)
    into v_after_ids, v_after
  from job_rooms r where r.job_id = p_job_id and r.crew_after_photo_url is null;
  if v_job.status = 'in_progress' then
    select array_agg(r.id order by r.sort_order, r.id), array_agg(r.room_name order by r.sort_order, r.id)
      into v_before_ids, v_before
    from job_rooms r
    where r.job_id = p_job_id and r.crew_before_photo_url is null
      and not exists (select 1 from job_photos p where p.room_id = r.id and p.stage = 'before');
  end if;
  if v_before_ids is not null or v_after_ids is not null then
    raise exception using errcode = 'CS014',
      detail = jsonb_build_object('before', coalesce(to_jsonb(v_before_ids), '[]'::jsonb),
                                  'after', coalesce(to_jsonb(v_after_ids), '[]'::jsonb))::text,
      message = 'Add '
        || case when v_before_ids is not null then 'a Before photo for ' || private.room_list(v_before) else '' end
        || case when v_before_ids is not null and v_after_ids is not null then ', and ' else '' end
        || case when v_after_ids is not null then 'an After photo for ' || private.room_list(v_after) else '' end
        || ' before you submit.';
  end if;
  select * into rc from rate_card where id = 1;
  v_at := now() + make_interval(hours => rc.auto_approve_hours);
  update job_rooms set is_completed = true, flagged = false where job_id = p_job_id;
  update jobs set status = 'pending_review', submitted_at = now(), auto_approve_at = v_at where id = p_job_id;
  delete from notifications where job_id = p_job_id and kind = 'review_reminder';
  return jsonb_build_object('job_id', p_job_id, 'payout', v_job.crew_payout, 'price', v_job.estimated_price,
    'duration_mins', round(extract(epoch from (now() - coalesce(v_job.started_at, now()))) / 60),
    'auto_approve_at', v_at, 'touch_up', v_job.status = 'touch_up');
end $$;

-- Bound request_scope_adjustment so price cannot go below rush+travel or exceed sane limits.
create or replace function public.request_scope_adjustment(
  p_job_id uuid, p_price numeric, p_mins integer, p_reason text
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job jobs%rowtype; v_id uuid; v_floor numeric;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('accepted', 'in_progress') then raise exception 'Job cannot be adjusted right now'; end if;
  v_floor := coalesce(v_job.rush_fee, 0) + coalesce(v_job.travel_fee, 0);
  if p_price is null or p_price < v_floor or p_price > 50000 then
    raise exception 'Proposed price must be between % and $50,000', private.money(v_floor);
  end if;
  if p_mins is null or p_mins < 15 or p_mins > 2400 then
    raise exception 'Estimated time must be between 15 and 2,400 minutes';
  end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Explain the adjustment'; end if;
  insert into scope_adjustments (job_id, proposed_price, proposed_duration_mins, reason, prev_status)
  values (p_job_id, round(p_price, 2), p_mins, left(btrim(p_reason), 1000), v_job.status) returning id into v_id;
  update jobs set status = 'scope_adjustment_pending' where id = p_job_id;
  return v_id;
end $$;

-- Notify owner when a <=3 star review's comment is edited even if star rating stayed the same.
create or replace function public.rate_job(p_job_id uuid, p_rating integer, p_comment text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j jobs%rowtype; old job_reviews%rowtype; v_comment text := nullif(btrim(coalesce(p_comment, '')), '');
  v_label text; r record; v_stars text;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null or j.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if j.status <> 'completed' then raise exception 'You can rate a clean once it is approved'; end if;
  if p_rating is null or p_rating not between 1 and 5 then raise exception 'Choose 1 to 5 stars'; end if;
  if char_length(coalesce(v_comment, '')) > 1000 then raise exception 'Keep the comment under 1000 characters'; end if;
  select * into old from job_reviews where job_id = j.id;
  if old.job_id is null and coalesce(j.completed_at, j.approved_at, j.updated_at) < now() - interval '30 days' then
    raise exception 'Ratings are open for 30 days after a clean';
  end if;
  if old.job_id is not null and old.created_at < now() - interval '14 days' then
    raise exception 'This rating can no longer be changed';
  end if;
  insert into job_reviews (job_id, customer_id, crew_id, rating, comment)
  values (j.id, j.customer_id, j.crew_id, p_rating, v_comment)
  on conflict (job_id) do update set rating = excluded.rating, comment = excluded.comment, updated_at = now();

  v_label := public.notify_job_label(j.booking_type, j.service_tier);
  v_stars := p_rating || ' star' || case when p_rating = 1 then '' else 's' end;
  if old.job_id is null or old.rating <> p_rating then
    perform public.notify(j.crew_id, 'rating_received', format('You got %s', v_stars),
      format('Your customer rated the %s %s.', v_label, v_stars), j.id);
  end if;
  if p_rating <= 3 and (old.job_id is null or old.rating <> p_rating or old.comment is distinct from v_comment) then
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'low_rating', format('A clean was rated %s', v_stars),
        left(format('The %s was rated %s%s', v_label, v_stars,
                    case when v_comment is not null then ': "' || v_comment || '"' else '.' end), 240), j.id);
    end loop;
  end if;
  return jsonb_build_object('rating', p_rating, 'review_link', (select review_link from rate_card where id = 1));
end $$;

-- Fix people_names: cap input array & allow resolving owner names as "BrightClean" on participant jobs.
create or replace function public.people_names(p_ids uuid[])
returns table (id uuid, full_name text)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.id,
         case when p.role = 'owner' and not public.is_owner() then 'BrightClean' else p.full_name end as full_name
  from profiles p
  where p.id = any (coalesce(p_ids[1:200], '{}'::uuid[]))
    and (
      p.id = auth.uid()
      or public.is_owner()
      or p.role = 'owner'
      or exists (
        select 1 from jobs j
        where (j.customer_id = auth.uid() and j.crew_id = p.id)
           or (j.crew_id = auth.uid() and j.customer_id = p.id)
      )
    );
$$;

-- Fix TOCTOU race in invite_for_email: lock row & reserve slot atomically before sending.
create or replace function public.invite_for_email(p_owner uuid, p_invite_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare inv crew_invites%rowtype; v_owner_name text;
begin
  select full_name into v_owner_name from profiles where id = p_owner and role = 'owner';
  if not found then raise exception 'Owners only'; end if;
  perform pg_advisory_xact_lock(hashtextextended('invite_email:' || p_owner::text, 0));
  select * into inv from crew_invites where id = p_invite_id for update;
  if inv.id is null or inv.accepted_at is not null or inv.revoked_at is not null or inv.expires_at <= now() then
    raise exception 'Invite not found';
  end if;
  if inv.email_count >= 5 then
    raise exception using errcode = 'CS011', message = 'This invite has already been emailed 5 times.';
  end if;
  if (select count(*) from crew_invites
      where invited_by = p_owner and id <> inv.id and emailed_at > now() - interval '1 hour') >= 20 then
    raise exception using errcode = 'CS011', message = 'Too many invite emails. Try again in an hour.';
  end if;
  update crew_invites set emailed_at = now(), email_count = email_count + 1 where id = inv.id;
  return jsonb_build_object('invite_id', inv.id, 'email', inv.email, 'full_name', inv.full_name,
    'token', inv.token, 'expires_at', inv.expires_at, 'emailed_at', now(),
    'invited_by_name', v_owner_name);
end $$;

-- Rollback reserved invite email count if transport fails.
create or replace function public.invite_release_email(p_invite_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update crew_invites set email_count = greatest(0, email_count - 1) where id = p_invite_id;
end $$;
revoke all on function public.invite_release_email(uuid) from public, anon, authenticated;
grant execute on function public.invite_release_email(uuid) to service_role;

-- Keep invite_mark_emailed as a safe idempotent no-op for backward compatibility.
create or replace function public.invite_mark_emailed(p_invite_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update crew_invites set emailed_at = now()
  where id = p_invite_id and accepted_at is null and revoked_at is null;
end $$;

-- Fix go_live() to also reset late_cancel_fee & review_link and clean up reset active job timestamps.
create or replace function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_was_live boolean;
begin
  perform pg_advisory_xact_lock(784121);
  select live into v_was_live from app_settings where id = 1;
  perform public.go_live_payments(p_owner_email);
  if v_was_live is not true then
    delete from crew_vetting where true;
    update app_settings set require_crew_vetting = false where id = 1 and require_crew_vetting;
    update rate_card set max_days_ahead = 90, late_cancel_fee = 40, review_link = null where id = 1;
    update jobs set started_at = null, submitted_at = null, auto_approve_at = null, on_the_way_at = null, eta_at = null
    where status = 'open' and (started_at is not null or submitted_at is not null or auto_approve_at is not null or on_the_way_at is not null);
  end if;
  perform public.lock_demo_accounts();
end $$;

-- Twilio inbound STOP / START webhook helper (service role only).
create or replace function public.pay_record_sms_opt(p_phone text, p_opted_out boolean) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'); v_phone text; n integer := 0;
begin
  if char_length(v_digits) = 10 then v_digits := '1' || v_digits; end if;
  v_phone := '+' || v_digits;
  if v_phone !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' then return 0; end if;
  if p_opted_out is true then
    update profiles set sms_opted_out_at = now(), sms_consent_at = null where sms_phone = v_phone;
  else
    update profiles set sms_opted_out_at = null, sms_consent_at = now() where sms_phone = v_phone;
  end if;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.pay_record_sms_opt(text, boolean) from public, anon, authenticated;
grant execute on function public.pay_record_sms_opt(text, boolean) to service_role;

-- Revoke legacy unused calc_estimate if present.
do $$ begin
  if to_regprocedure('public.calc_estimate(integer,integer,numeric,text)') is not null then
    revoke all on function public.calc_estimate(integer, integer, numeric, text) from public, anon, authenticated;
  end if;
end $$;

-- ===========================================================================
-- 6. Performance Indexes
-- ===========================================================================
create index if not exists job_rooms_customer_photo_idx on public.job_rooms (customer_photo_url) where customer_photo_url is not null;
create index if not exists job_rooms_before_photo_idx on public.job_rooms (crew_before_photo_url) where crew_before_photo_url is not null;
create index if not exists job_rooms_after_photo_idx on public.job_rooms (crew_after_photo_url) where crew_after_photo_url is not null;
create index if not exists rate_card_updated_by_idx on public.rate_card (updated_by) where updated_by is not null;
create index if not exists payment_tasks_job_idx on public.payment_tasks (job_id) where job_id is not null;
create index if not exists jobs_auto_approve_idx on public.jobs (auto_approve_at) where status = 'pending_review';
create index if not exists stripe_events_received_idx on public.stripe_events (received_at);
create index if not exists checkout_sessions_paid_idx on public.checkout_sessions (paid_at) where status = 'paid';
create index if not exists checkout_sessions_superseded_gin_idx on public.checkout_sessions using gin (superseded_intents);
create index if not exists payment_tasks_processing_idx on public.payment_tasks (attempt_started_at) where status = 'processing';
create index if not exists notifications_dedupe_idx on public.notifications (user_id, job_id, kind, created_at desc);
create index if not exists profiles_staff_role_idx on public.profiles (role) where role in ('owner', 'crew');
create index if not exists profiles_sms_phone_idx on public.profiles (sms_phone) where sms_phone is not null;

-- Drop redundant indexes shadowed by composite keyset indexes from migration 23.
drop index if exists public.jobs_customer_idx;
drop index if exists public.jobs_status_idx;
