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
