-- ClearSweep v0.7.1 — four fixes from the review of 0.7.0.
--
--   1. Owner payment alerts. A customer's dispute and a refund that bounced after Stripe accepted
--      it were only a log line, so the owner heard about a dispute through Stripe's own email and
--      never about a bounced refund. pay_alert_owner() puts both in every owner's bell (and push /
--      email when those are set up), tied to the clean when the payment belongs to one.
--   2. No new booking while a charge has failed. A customer whose balance or visit deposit failed
--      could keep booking (credit cleans and their plan's visits included, since the plan and
--      credits are granted when the clean is approved, before the balance is charged). The check
--      sits in confirm_clean_checked(), which every booking path calls: it refuses at prepare time,
--      before the card is touched, and should it newly apply at finalize the deposit is refunded
--      by the existing customer-refusal branch of pay_finalize_checkout().
--   3. A cleaner can start a clean only from 2 hours before its arrival window once the app is
--      live. Until now a clean booked weeks out could be started, photographed and submitted at
--      once, auto-approving 24 hours later. The demo database (not live) is unchanged.
--   4. Removing a card is no longer refused for ever by a cancelled clean whose deposit was still
--      due or had failed (nothing is owed there). A charge still being checked keeps blocking.
--
-- Rules this migration keeps:
--   * no table or column changes; every existing answer is what it was, except the two new
--     refusals and the one card-removal refusal that is lifted;
--   * a failed charge the owner marks paid, or the customer retries (balance back to 'due'),
--     lifts the booking check at once; 'checking' (a person is looking in Stripe) does not block;
--   * no card details or Stripe text reach a notification body.

-- ---------------------------------------------------------------------------
-- 1. Owner payment alerts
-- ---------------------------------------------------------------------------
create function public.pay_alert_owner(p_kind text, p_intent_id text, p_amount_cents integer)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_job uuid;
  v_title text;
  v_body text;
  v_amount text := case when p_amount_cents is not null and p_amount_cents > 0
                        then '$' || to_char(p_amount_cents / 100.0, 'FM999,999,990.00') end;
  v_sent integer := 0;
  r record;
begin
  if p_kind not in ('dispute', 'refund_failed') then return 0; end if;
  if coalesce(p_intent_id, '') <> '' then
    select job_id into v_job from checkout_sessions
    where stripe_payment_intent_id = p_intent_id or superseded_intents @> array[p_intent_id]
    order by created_at limit 1;
    if v_job is null then
      select job_id into v_job from payments where stripe_payment_intent_id = p_intent_id;
    end if;
  end if;
  if p_kind = 'dispute' then
    v_title := 'A customer disputed a charge';
    v_body := format('A charge%s was disputed with the customer''s bank. Respond in Stripe before its deadline.',
                     coalesce(' of ' || v_amount, ''));
  else
    v_title := 'A refund did not go through';
    v_body := format('A refund%s failed at the customer''s bank after it was sent. Check it in Stripe and pay the customer another way.',
                     coalesce(' of ' || v_amount, ''));
  end if;
  for r in select id from profiles where role = 'owner' order by id loop
    perform public.notify(r.id, 'payment_alert', v_title, v_body, v_job);
    v_sent := v_sent + 1;
  end loop;
  return v_sent;
end $$;


-- ---------------------------------------------------------------------------
-- 2. No new booking while a charge on one of the customer's cleans has failed
-- ---------------------------------------------------------------------------
-- Same signature and body as 20261203000020, with the unpaid check first in exactly the cases
-- the horizon is checked (a customer, with a checkout reference, that has not already booked),
-- so a retried checkout that already produced its clean still answers as before.
create or replace function public.confirm_clean_checked(
  p_request_id uuid, p_expected_total numeric, p_expected_deposit numeric, p_expected_cancel_hours numeric,
  p_booking_type text, p_tier text, p_address text, p_lat double precision, p_lng double precision,
  p_sqft integer, p_bedrooms integer, p_bathrooms numeric, p_flooring text[], p_condition text,
  p_scheduled_window timestamptz, p_scheduled_end timestamptz, p_layout_notes text, p_rooms jsonb,
  p_plan text default null, p_card_last4 text default '4242'
) returns uuid
language plpgsql security definer set search_path = public as $$
begin
  if p_request_id is not null
     and exists (select 1 from profiles where id = auth.uid() and role = 'customer')
     and not exists (select 1 from jobs where customer_id = auth.uid() and booking_request_id = p_request_id) then
    if exists (select 1 from jobs where customer_id = auth.uid() and status <> 'cancelled'
                 and (balance_status = 'failed' or deposit_status = 'failed')) then
      raise exception 'A payment on one of your cleans didn''t go through. Update your card and retry it from that clean before booking another.';
    end if;
    perform private.horizon_check(p_scheduled_window);
  end if;
  return public.confirm_clean_window(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

-- ---------------------------------------------------------------------------
-- 3. A clean starts no earlier than 2 hours before its arrival window (live only)
-- ---------------------------------------------------------------------------
create or replace function public.start_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_window timestamptz;
begin
  select scheduled_window into v_window from jobs
  where id = p_job_id and crew_id = auth.uid() and status = 'accepted';
  if found and coalesce((select live from app_settings where id = 1), false)
     and v_window is not null and v_window > now() + interval '2 hours' then
    raise exception 'You can start this clean from 2 hours before its arrival window';
  end if;
  update jobs set status = 'in_progress', started_at = now()
  where id = p_job_id and crew_id = auth.uid() and status = 'accepted';
  if not found then raise exception 'Job cannot be started right now'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Card removal and cancelled cleans
-- ---------------------------------------------------------------------------
-- Same body as 20261203000020 except the "payment outstanding" check.
create or replace function public.pay_clear_card(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me profiles%rowtype; v_customer text;
begin
  -- The profile lock is the one pay_finalize_checkout() and pay_set_card() write under.
  select * into me from profiles where id = p_user for update;
  if me.id is null then raise exception 'Account not found'; end if;

  if exists (select 1 from payment_tasks where customer_id = p_user and status in ('queued', 'processing'))
     or exists (select 1 from checkout_sessions where customer_id = p_user and status = 'paid') then
    raise exception using errcode = 'CS010',
      message = 'A payment is in progress. You can remove your card once it has finished.';
  end if;
  -- A checkout that is open with an intent attached may be confirmed in Stripe at this very
  -- moment (another tab): finalize would then book a clean and write back the label of a card
  -- that was just detached. stripe_payment_intent_id holds the PaymentIntent or, for a zero
  -- deposit, the SetupIntent. An expired session takes no new payment attempt.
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
  -- Nothing is owed on a cancelled clean (an uncollected forfeit is never charged), so only a
  -- charge whose outcome is still being checked holds the card there.
  if exists (select 1 from jobs where customer_id = p_user and payments_mode = 'stripe'
               and ((status <> 'cancelled' and (balance_status in ('due', 'failed') or deposit_status in ('due', 'failed')))
                    or balance_status = 'checking' or deposit_status = 'checking')) then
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

-- ---------------------------------------------------------------------------
-- 5. Privileges
-- ---------------------------------------------------------------------------
-- confirm_clean_checked, start_job and pay_clear_card keep the grants they had (create or replace keeps them).
revoke all on function public.pay_alert_owner(text, text, integer) from public, anon, authenticated;
grant execute on function public.pay_alert_owner(text, text, integer) to service_role;
