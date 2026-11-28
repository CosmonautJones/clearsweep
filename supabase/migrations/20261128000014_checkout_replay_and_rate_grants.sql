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
