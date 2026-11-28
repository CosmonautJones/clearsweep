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
