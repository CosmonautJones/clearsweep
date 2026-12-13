-- 1.10.0 (migration 20261213000032): the AI assistant booking door's read-only functions.
-- Run against a migrated, disposable *demo* database with psql -v ON_ERROR_STOP=1. Rolls back.
begin;

do $$
declare
  r jsonb; ru jsonb; inside jsonb; q_logged_in jsonb;
  w timestamptz := date_trunc('day', now() at time zone 'America/Detroit') at time zone 'America/Detroit' + interval '3 days 8 hours';
  rush_w timestamptz := now() + interval '2 hours';
  far_w timestamptz := now() + make_interval(days => private.max_days_ahead() + 5);
  forbidden text[] := array['crew_payout', 'business_take', 'travel_fee_cleaner', 'travel_fee_business', 'hub_id',
                            'hub_name', 'distance_miles', 'plan_id', 'deep_rate', 'full_value'];
  k text;
begin
  -- 1. Anyone (the public key) can call both, and nothing private comes back.
  set local role anon;
  ru := public.assistant_rules();
  if ru ->> 'currency' <> 'USD' or (ru ->> 'max_days_ahead')::int < 14 or ru ->> 'deposit_pct' is null then
    raise exception 'test 1: rules %', ru;
  end if;
  r := public.assistant_quote('deep', 1800, 3, 2, array['carpet'], 'moderate', w);
  foreach k in array forbidden loop
    if r ? k or r::text like '%' || k || '%' then raise exception 'test 1: quote leaks %: %', k, r; end if;
  end loop;
  if r ->> 'booking_type' <> 'baseline_deep' or (r ->> 'total')::numeric <= 0 then raise exception 'test 1: quote %', r; end if;
  if r::text ~* '(travel ·|hub)' then raise exception 'test 1: travel or hub line without a location: %', r; end if;
  reset role;

  -- 2. The total matches what the booking screen's own pricing gives for the same first clean.
  inside := public.compute_quote('baseline_deep', 'deep', 1800, 3, 2, array['carpet'], 'moderate', null, null, w, null);
  if (inside ->> 'total')::numeric <> (r ->> 'total')::numeric or (inside ->> 'deposit')::numeric <> (r ->> 'deposit')::numeric then
    raise exception 'test 2: door % vs booking %', r ->> 'total', inside ->> 'total';
  end if;
  if jsonb_array_length(r -> 'lines') <> jsonb_array_length(inside -> 'lines') then raise exception 'test 2: lines differ'; end if;
  if (r ->> 'balance')::numeric <> (r ->> 'total')::numeric - (r ->> 'deposit')::numeric then raise exception 'test 2: balance %', r; end if;

  -- 3. Move-out costs more than deep for the same home.
  if (public.assistant_quote('move_out', 1800, 3, 2, array['carpet'], 'moderate', w) ->> 'total')::numeric <= (r ->> 'total')::numeric then
    raise exception 'test 3: move-out not above deep';
  end if;

  -- 4. Rush: a window inside the rush hours adds the rush fee; a past or too-far window is priced without one.
  r := public.assistant_quote('deep', 1800, 3, 2, '{}', 'moderate', rush_w);
  if (r ->> 'rush')::boolean is not true or (r ->> 'rush_fee')::numeric <= 0 then raise exception 'test 4: rush %', r; end if;
  r := public.assistant_quote('deep', 1800, 3, 2, '{}', 'moderate', now() - interval '1 day');
  if (r ->> 'rush')::boolean or r ->> 'priced_window' is not null then raise exception 'test 4: past window %', r; end if;
  r := public.assistant_quote('deep', 1800, 3, 2, '{}', 'moderate', far_w);
  if (r ->> 'rush')::boolean or r ->> 'priced_window' is not null then raise exception 'test 4: far window %', r; end if;

  -- 5. Only deep and move_out are quoted (maintenance needs a plan and a finished baseline); bad condition refused.
  begin
    perform public.assistant_quote('standard', 1800, 3, 2, '{}', 'moderate', null);
    raise exception 'test 5: standard was quoted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.assistant_quote('deep', 1800, 3, 2, '{}', 'filthy', null);
    raise exception 'test 5: bad condition was quoted';
  exception when sqlstate '22023' then null;
  end;

  -- 6. Out-of-range sizes are clamped by the rate card's own limits, never an error.
  r := public.assistant_quote('deep', 999999, 99, 99, array['carpet','carpet','nope'], null, null);
  if (r ->> 'total')::numeric <= 0 then raise exception 'test 6: %', r; end if;

  -- 7. Nothing was written: both functions are stable and the door holds no table.
  if exists (select 1 from pg_proc where proname in ('assistant_quote', 'assistant_rules') and provolatile <> 's') then
    raise exception 'test 7: a door function is not stable';
  end if;
  if has_function_privilege('anon', 'public.compute_quote(text,text,integer,integer,numeric,text[],text,double precision,double precision,timestamptz,text)', 'execute') then
    raise notice 'note: compute_quote is callable by anon (unchanged by this migration)';
  end if;
  raise notice 'assistant-door: all tests passed';
end $$;

rollback;
