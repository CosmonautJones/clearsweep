-- 1.6.0: booking clarity.
-- 1. The quote's first line read "Deep-clean base · up to 1,800 sq ft, 3 bd / 2 ba", which customers took as
--    their own home's size. It now says what the base price covers. Function body is otherwise unchanged
--    from 20261208000024 (only that one label differs).
-- 2. Plan perks said "N deep-clean credits / year", but credits are earned at 1 per 12 completed visits.
--    The perks now say both, so the plan step reads the same everywhere.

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
  lines := lines || jsonb_build_object('label', format('Deep-clean base price (covers homes up to %s sq ft, %s bed, %s bath)', to_char(rc.base_sqft, 'FM9,999'), rc.base_bedrooms, rc.base_bathrooms), 'amount', rc.deep_base);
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


-- Perks: replace any "... credit(s) / year" line with the real rule, keeping the plan's own number.
update subscription_plans
set perks = array(
  select case
    when p ~* 'credits? */ *year'
      then format('About %s free deep clean%s a year (1 per 12 visits)', deep_credits_per_year,
                  case when deep_credits_per_year = 1 then '' else 's' end)
    else p end
  from unnest(perks) with ordinality as t(p, n) order by n)
where exists (select 1 from unnest(perks) p where p ~* 'credits? */ *year');
