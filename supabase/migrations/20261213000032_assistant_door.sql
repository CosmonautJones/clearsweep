-- ScrubSite 1.10.0 — the AI assistant booking door (migration 32).
--
-- Lets a customer's own AI assistant (ChatGPT, Claude, Gemini, Siri…) price a clean and read the booking
-- rules without signing in, through /api/assistant/v1/* and /api/mcp. Two read-only functions, both
-- callable with the public (anon) key:
--
--   public.assistant_rules()  → the booking rules an assistant needs to explain them: how far ahead,
--                               rush window and fee, deposit share, free-cancellation window, late fee,
--                               travel fee and service radius.
--   public.assistant_quote(…) → the price of a FIRST clean (Baseline Deep Clean, deep or move-out tier)
--                               from the owner's rate card, by home size only.
--
-- What they never return: any address or coordinate (no location goes in, so there is no travel fee
-- and no hub), cleaner pay, the business's take, or anything about any customer. The numbers are the
-- same ones anyone sees in the booking screen after signing up. Nothing is written.
--
-- Booking itself is unchanged: the assistant hands the customer a link, and the customer signs in,
-- adds the address and pays the deposit in the normal booking screen (book_clean / checkout), where
-- the price is worked out again with the address and the customer's own plan.
--
-- Safe to apply before or after the 1.10.0 deploy: until it is applied, the door answers
-- "not set up yet" (503) and nothing else changes.
-- Test: tests/assistant-door.sql (rolls back).

create or replace function public.assistant_rules() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'currency', 'USD',
    'time_zone', 'America/Detroit',
    'max_days_ahead', private.max_days_ahead(),
    'rush_hours', rc.rush_hours,
    'rush_pct', rc.rush_pct,
    'deposit_pct', rc.deposit_pct,
    'cancel_free_hours', rc.cancel_free_hours,
    'late_cancel_fee', rc.late_cancel_fee,
    'travel_free_miles', rc.travel_free_miles,
    'travel_per_mile', rc.travel_per_mile,
    'max_service_miles', rc.max_service_miles)
  from rate_card rc
  where rc.id = 1;
$$;

create or replace function public.assistant_quote(
  p_service text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_window timestamptz default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_tier text;
  v_cond text := coalesce(p_condition, 'moderate');
  v_window timestamptz := p_window;
  q jsonb;
begin
  if p_service is null or p_service not in ('deep', 'move_out') then
    raise exception 'ASSIST1: service must be deep or move_out' using errcode = '22023';
  end if;
  if v_cond not in ('light', 'moderate', 'heavy') then
    raise exception 'ASSIST2: condition must be light, moderate or heavy' using errcode = '22023';
  end if;
  v_tier := p_service;
  -- A time that can't be booked is priced as if no time were given (no rush fee), never as a rush.
  if v_window is not null and (v_window <= now()
      or (v_window at time zone 'America/Detroit')::date > (now() at time zone 'America/Detroit')::date + private.max_days_ahead()) then
    v_window := null;
  end if;

  -- Every new client's first clean is a Baseline Deep Clean (deep or move-out tier); no plan, no location.
  q := public.compute_quote('baseline_deep', v_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, v_cond,
                            null, null, v_window, null);

  return jsonb_build_object(
    'service', p_service,
    'booking_type', 'baseline_deep',
    'lines', coalesce((select jsonb_agg(jsonb_build_object('label', l ->> 'label', 'amount', (l ->> 'amount')::numeric))
                       from jsonb_array_elements(q -> 'lines') l), '[]'::jsonb),
    'total', (q ->> 'total')::numeric,
    'deposit', (q ->> 'deposit')::numeric,
    'balance', (q ->> 'balance')::numeric,
    'deposit_pct', (q ->> 'deposit_pct')::numeric,
    'rush', coalesce((q ->> 'rush')::boolean, false),
    'rush_fee', coalesce((q ->> 'rush_fee')::numeric, 0),
    'labor_hours', (q ->> 'labor_hours')::numeric,
    'priced_window', v_window,
    'rules', public.assistant_rules());
end $$;

revoke all on function public.assistant_rules() from public;
revoke all on function public.assistant_quote(text, integer, integer, numeric, text[], text, timestamptz) from public;
grant execute on function public.assistant_rules() to anon, authenticated, service_role;
grant execute on function public.assistant_quote(text, integer, integer, numeric, text[], text, timestamptz) to anon, authenticated, service_role;

comment on function public.assistant_quote(text, integer, integer, numeric, text[], text, timestamptz) is
  '1.10.0: first-clean (Baseline Deep) price for AI assistants, by home size only. Customer-facing figures only; no location, no payouts. Read-only.';
comment on function public.assistant_rules() is
  '1.10.0: booking rules for AI assistants (horizon, rush, deposit, cancellation, travel, service radius). Read-only.';
