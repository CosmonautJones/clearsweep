-- ClearSweep v0.5.1 — fixes from the independent review of pilot operations (20261130000017).
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-phase2.md.
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 8 grants the app's RPCs.

-- ---------------------------------------------------------------------------
-- 1. A cancelled job can never be brought back by a stale scope request
-- ---------------------------------------------------------------------------
-- The cleaner is not told "the customer declined" when the request closed because the whole
-- clean was cancelled (they get job_cancelled instead).
create or replace function public.scope_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if tg_op = 'INSERT' then
      if new.status = 'pending' then
        perform public.notify(j.customer_id, 'scope_requested', 'Your cleaner asked for a change',
          'Your cleaner proposed a change to the price and time of your clean. Review it in the app.', j.id);
      end if;
    elsif old.status = 'pending' and new.status in ('approved', 'rejected') and j.status <> 'cancelled' then
      perform public.notify(j.crew_id, 'scope_answered',
        case when new.status = 'approved' then 'Scope change approved' else 'Scope change declined' end,
        case when new.status = 'approved' then 'The customer approved your proposed change. You can carry on.'
             else 'The customer declined your proposed change. The original scope stands.' end,
        j.id, '{inapp,push}');
    end if;
  exception when others then
    raise warning 'clearsweep: scope notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- Whatever cancels a job (customer, owner, no-show, a future path, the SQL editor) also closes
-- its open scope requests. Deliberately not wrapped in an exception handler: if the requests
-- cannot be closed, the cancellation must not go through either.
create function public.jobs_close_scope_requests() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update scope_adjustments set status = 'rejected', responded_at = now()
  where job_id = new.id and status = 'pending';
  return null;
end $$;

create trigger jobs_close_scope_requests after update on public.jobs
  for each row
  when (new.status = 'cancelled' and old.status is distinct from new.status)
  execute function public.jobs_close_scope_requests();

-- Requests left open on jobs that were cancelled before this migration.
update public.scope_adjustments set status = 'rejected', responded_at = now()
where status = 'pending' and job_id in (select id from public.jobs where status = 'cancelled');

-- Locks the job first, then the request: the same order as every function that cancels a job,
-- so an answer and a cancellation arriving together cannot deadlock or both win.
create or replace function public.respond_scope_adjustment(p_adjustment_id uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_job_id uuid; v_adj scope_adjustments%rowtype; v_job jobs%rowtype; rc rate_card%rowtype; v_sub numeric;
begin
  select job_id into v_job_id from scope_adjustments where id = p_adjustment_id;
  if v_job_id is null then raise exception 'Adjustment not found'; end if;
  select * into v_job from jobs where id = v_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  select * into v_adj from scope_adjustments where id = p_adjustment_id for update;
  if v_adj.id is null or v_adj.status <> 'pending' or v_job.status <> 'scope_adjustment_pending' then
    raise exception 'This request is no longer open';
  end if;
  update scope_adjustments set status = case when p_approve then 'approved' else 'rejected' end, responded_at = now()
  where id = v_adj.id;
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

-- ---------------------------------------------------------------------------
-- 2. Notifications: one per person, job and kind in ten minutes
-- ---------------------------------------------------------------------------
-- Still the only writer and still never raises. Twenty reschedules or five release / claim
-- cycles in a row write one row per recipient and kind; the row that is already there takes
-- the latest wording so the bell never shows an out-of-date time. Not limited: the reminders
-- (once only, notifications_once_idx), the money and review events nobody may miss, and chat,
-- which has its own unread-aware limit in messages_notify().
create or replace function public.notify(
  p_user uuid, p_kind text, p_title text, p_body text, p_job uuid,
  p_channels text[] default '{inapp,push,email}'
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_title text := left(coalesce(nullif(btrim(p_title), ''), 'ClearSweep'), 80);
  v_body text := left(coalesce(p_body, ''), 240);
  v_recent uuid;
begin
  if p_user is null or p_kind is null then return; end if;
  if p_job is not null
     and p_kind not in ('review_reminder', 'visit_reminder', 'job_completed', 'job_paid_out', 'job_cancelled',
                        'review_ready', 'touch_up_requested', 'new_message') then
    select id into v_recent from notifications
    where user_id = p_user and job_id = p_job and kind = p_kind and created_at > now() - interval '10 minutes'
    order by created_at desc, id limit 1;
    if v_recent is not null then
      -- Not sent again (delivered_at stays), but back at the top of the bell and unread.
      update notifications set title = v_title, body = v_body, created_at = now(), read_at = null
      where id = v_recent and (title, body) is distinct from (v_title, v_body);
      return;
    end if;
  end if;
  insert into notifications (user_id, job_id, kind, title, body, channels)
  select p_user, p_job, p_kind, v_title, v_body, coalesce(p_channels, '{inapp,push,email}')
  where exists (select 1 from profiles where id = p_user)
    and (p_job is null or exists (select 1 from jobs where id = p_job))
  on conflict do nothing;
exception when others then
  raise warning 'clearsweep: notification % not written (%)', p_kind, sqlerrm;
end $$;

-- Changes from 20261130000017: a clean that goes back to open (owner unassign, crew no-show,
-- hand-back, deactivated cleaner) is offered to the active crew again and the customer is told
-- a new cleaner is being found; a cancellation only names the customer when the customer did it.
create or replace function public.jobs_notify_update() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_actor uuid; v_actor_owner boolean := false;
  v_label text; v_when text; v_customer text; v_crew text; v_prev_crew text; r record;
begin
  begin
    v_actor := auth.uid();
    if v_actor is not null then
      v_actor_owner := exists (select 1 from profiles where id = v_actor and role = 'owner');
    end if;
    v_label := public.notify_job_label(new.booking_type, new.service_tier);
    v_when := public.notify_when(new.scheduled_window);
    select coalesce(nullif(full_name, ''), 'The customer') into v_customer from profiles where id = new.customer_id;
    select coalesce(nullif(full_name, ''), 'Your cleaner') into v_crew from profiles where id = new.crew_id;
    v_customer := coalesce(v_customer, 'The customer');
    v_crew := coalesce(v_crew, 'Your cleaner');

    -- Cancelled: by the customer (cancel_job), by the owner (owner_cancel_job, no-show), or by
    -- nobody signed in (cron, SQL editor).
    if new.status = 'cancelled' and old.status <> 'cancelled' then
      perform public.notify(new.crew_id, 'job_cancelled', 'A clean was cancelled',
        format('The %s on %s was cancelled.', v_label, v_when), new.id);
      if not v_actor_owner then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_cancelled', 'A clean was cancelled',
            case when v_actor is not null and v_actor = new.customer_id
                 then format('%s cancelled the %s on %s.', v_customer, v_label, v_when)
                 else 'This clean was cancelled.' end, new.id);
        end loop;
      end if;
      if v_actor is distinct from new.customer_id then
        perform public.notify(new.customer_id, 'job_cancelled', 'Your clean was cancelled',
          format('Your %s on %s was cancelled.%s', v_label, v_when,
                 case when exists (select 1 from payments where job_id = new.id and kind = 'refund')
                      then ' Your deposit will be refunded.' else ' Message us if you have any questions.' end), new.id);
      end if;
      return null;
    end if;

    if new.status = 'completed' and old.status <> 'completed' then
      perform public.notify(new.customer_id, 'job_completed', 'Your clean is complete',
        format('Your %s is approved and complete. Thank you!', v_label), new.id);
      perform public.notify(new.crew_id, 'job_paid_out', 'Clean approved',
        format('The %s on %s was approved. Your payout is $%s.', v_label, v_when,
               to_char(new.crew_payout, 'FM999,990.00')), new.id, '{inapp,push}');
      return null;
    end if;

    -- Claimed, assigned, reassigned, unassigned or handed back.
    if old.crew_id is distinct from new.crew_id then
      if old.crew_id is not null then
        if new.crew_id is null and v_actor = old.crew_id then
          select coalesce(nullif(full_name, ''), 'A cleaner') into v_prev_crew from profiles where id = old.crew_id;
          for r in select id from profiles where role = 'owner' order by id loop
            perform public.notify(r.id, 'job_released', 'A cleaner handed back a clean',
              format('%s handed back the %s on %s. It is open again.', coalesce(v_prev_crew, 'A cleaner'), v_label, v_when), new.id);
          end loop;
        else
          perform public.notify(old.crew_id, 'job_unassigned', 'A clean was taken off your schedule',
            format('The %s on %s is no longer assigned to you.', v_label, v_when), new.id);
        end if;
      end if;
      if new.crew_id is not null then
        if old.crew_id is null then
          perform public.notify(new.customer_id, 'crew_assigned', 'Your cleaner is confirmed',
            format('%s will take care of your %s on %s.', v_crew, v_label, v_when), new.id);
        else
          perform public.notify(new.customer_id, 'crew_changed', 'Your cleaner changed',
            format('%s will now take care of your %s on %s.', v_crew, v_label, v_when), new.id);
        end if;
        -- A claim (accept_job) is the cleaner's own action; an assignment is somebody else's.
        if v_actor is distinct from new.crew_id then
          perform public.notify(new.crew_id, 'job_assigned', 'You have a new clean',
            format('You were assigned a %s on %s.', v_label, v_when), new.id);
        end if;
      elsif new.status = 'open' then
        -- Open again: the customer hears a new cleaner is coming, and the rest of the active
        -- crew can claim it (the cleaner who just lost or handed back the job is not asked).
        perform public.notify(new.customer_id, 'crew_changed', 'Your cleaner changed',
          'We''re assigning a new cleaner to your clean.', new.id);
        for r in select id from profiles
                 where role = 'crew' and crew_active and id is distinct from old.crew_id order by id loop
          perform public.notify(r.id, 'job_available', 'New clean available',
            format('A %s on %s is open. Claim it in the app.', v_label, v_when), new.id, '{inapp,push}');
        end loop;
      end if;
    end if;

    if old.status is distinct from new.status then
      if old.status = 'accepted' and new.status = 'in_progress' then
        perform public.notify(new.customer_id, 'job_started', 'Your clean has started',
          format('%s has started your %s.', v_crew, v_label), new.id, '{inapp,push}');
      elsif new.status = 'pending_review' then
        perform public.notify(new.customer_id, 'review_ready', 'Your clean is ready to review',
          format('Look over the photos, then approve or ask for a touch-up.%s',
                 case when new.auto_approve_at is not null
                      then format(' It is approved automatically on %s.', public.notify_when(new.auto_approve_at))
                      else '' end), new.id);
      elsif new.status = 'touch_up' then
        perform public.notify(new.crew_id, 'touch_up_requested', 'Touch-up requested',
          format('The customer flagged rooms on the %s. Check their notes and retake the After photos.', v_label), new.id);
      end if;
    end if;

    if (old.scheduled_window is distinct from new.scheduled_window or old.scheduled_end is distinct from new.scheduled_end)
       and new.status not in ('cancelled', 'completed') then
      if v_actor is distinct from new.customer_id then
        perform public.notify(new.customer_id, 'job_rescheduled', 'Your clean was rescheduled',
          format('Your %s is now on %s.', v_label, v_when), new.id);
      end if;
      if v_actor is distinct from new.crew_id then
        perform public.notify(new.crew_id, 'job_rescheduled', 'A clean was rescheduled',
          format('The %s for %s moved to %s.', v_label, v_customer, v_when), new.id);
      end if;
      if v_actor = new.customer_id then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_rescheduled', 'A clean was rescheduled',
            format('%s moved the %s to %s.', v_customer, v_label, v_when), new.id);
        end loop;
      end if;
    end if;
  exception when others then
    raise warning 'clearsweep: job notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Chat: the owner takes part, and a message on an unassigned clean reaches somebody
-- ---------------------------------------------------------------------------
drop policy messages_read on public.messages;
create policy messages_read on public.messages for select to authenticated
  using (public.is_job_participant(job_id) or (select public.is_owner()));
drop policy messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated
  with check (sender_id = (select auth.uid())
              and (public.is_job_participant(job_id) or (select public.is_owner())));
-- The column grant is unchanged: insert (job_id, sender_id, content).

-- Customer → the assigned cleaner and every owner (by email too while nobody is assigned);
-- cleaner → the customer; owner → the customer and the assigned cleaner, as "BrightClean".
-- Each recipient hears at most once per 10 minutes while they have not read the last one.
-- The message text is never copied into the notification (it may hold a door code).
create or replace function public.messages_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; v_from text; v_when text; v_owner_channels text[]; r record;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if j.id is null then return null; end if;
    v_when := public.notify_when(j.scheduled_window);
    v_owner_channels := case when j.crew_id is null then '{inapp,push,email}'::text[] else '{inapp,push}'::text[] end;
    if new.sender_id = j.customer_id or new.sender_id = j.crew_id then
      select coalesce(nullif(full_name, ''), 'Someone') into v_from from profiles where id = new.sender_id;
      v_from := coalesce(v_from, 'Someone');
    elsif exists (select 1 from profiles where id = new.sender_id and role = 'owner') then
      v_from := 'BrightClean';
    else
      return null;
    end if;
    for r in
      select j.crew_id as id, '{inapp,push}'::text[] as channels, false as is_owner
        where new.sender_id = j.customer_id and j.crew_id is not null
      union all
      select p.id, v_owner_channels, true from profiles p
        where new.sender_id = j.customer_id and p.role = 'owner'
      union all
      select j.customer_id, '{inapp,push}'::text[], false
        where new.sender_id is distinct from j.customer_id
      union all
      select j.crew_id, '{inapp,push}'::text[], false
        where new.sender_id is distinct from j.customer_id and new.sender_id is distinct from j.crew_id
          and j.crew_id is not null
    loop
      continue when r.id is null or r.id = new.sender_id;
      continue when exists (select 1 from notifications n
                            where n.user_id = r.id and n.job_id = j.id and n.kind = 'new_message'
                              and n.read_at is null and n.created_at > now() - interval '10 minutes');
      perform public.notify(r.id, 'new_message', 'New message',
        case when r.is_owner
             then format('%s sent a message about the clean on %s.%s', v_from, v_when,
                         case when j.crew_id is null then ' No cleaner is assigned yet.' else '' end)
             else format('%s sent you a message about the clean on %s.', v_from, v_when) end,
        j.id, r.channels);
    end loop;
  exception when others then
    raise warning 'clearsweep: message notification skipped (%)', sqlerrm;
  end;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Arrival windows: finite, within 120 days, 1 to 8 hours long
-- ---------------------------------------------------------------------------
create function public.arrival_window_ok(p_window timestamptz, p_end timestamptz) returns boolean
language sql stable set search_path = public as $$
  select coalesce(isfinite(p_window) and isfinite(p_end)
                  and p_window > now() and p_window <= now() + interval '120 days'
                  and p_end - p_window between interval '1 hour' and interval '8 hours', false);
$$;

-- Unchanged from 20261130000017 except for the window check.
create or replace function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or not (v_owner or v_job.customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be rescheduled'; end if;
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
  update jobs set scheduled_window = p_window, scheduled_end = p_end
  where id = v_job.id and (scheduled_window is distinct from p_window or scheduled_end is distinct from p_end);
  -- A reminder already sent for the old time must not stop the one for the new time.
  if p_window > now() + interval '24 hours' then
    delete from notifications where job_id = v_job.id and kind = 'visit_reminder';
  end if;
end $$;

-- confirm_clean() is wrapped, not rewritten: the implementation from 20261128000014 keeps its
-- body under a new name that no API role may call, and the endpoint checks the window first.
-- The check is skipped where the implementation answers before looking at the window (a caller
-- who is not a customer, a missing checkout reference, a retried checkout), so those answers
-- are exactly what they were.
alter function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  rename to confirm_clean_base;
revoke execute on function public.confirm_clean_base(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  from public, anon, authenticated;

create function public.confirm_clean(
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
     and not exists (select 1 from jobs where customer_id = auth.uid() and booking_request_id = p_request_id)
     and not public.arrival_window_ok(p_scheduled_window, p_scheduled_end) then
    raise exception 'Choose a new arrival window';
  end if;
  return public.confirm_clean_base(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

-- ---------------------------------------------------------------------------
-- 5. Push subscriptions: only real push services, and no taking over a device
-- ---------------------------------------------------------------------------
-- The same rule as src/lib/notify/endpoints.ts. https only; no user info, no port other than
-- 443, no IP literal (a host must be one of the names below, so no address can match).
create function public.push_endpoint_allowed(p_endpoint text) returns boolean
language plpgsql immutable set search_path = public as $$
declare v_authority text; v_host text;
begin
  if p_endpoint is null or char_length(p_endpoint) > 1000 or left(p_endpoint, 8) <> 'https://'
     or p_endpoint ~ '[[:space:][:cntrl:]\\]' then
    return false;
  end if;
  v_authority := substring(p_endpoint from '^https://([^/?#]*)');
  if v_authority is null or position('@' in v_authority) > 0 then return false; end if;
  v_host := lower(regexp_replace(v_authority, ':443$', ''));
  if v_host !~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' then return false; end if;
  return v_host in ('fcm.googleapis.com', 'updates.push.services.mozilla.com')
      or v_host like '%.push.apple.com'
      or v_host like '%.notify.windows.com';
end $$;

-- Endpoints saved before the allowlist existed.
delete from public.push_subscriptions where not public.push_endpoint_allowed(endpoint);

-- A browser that signs in as somebody else still moves its subscription to them, but only by
-- presenting the keys already stored for that endpoint: knowing somebody's endpoint URL is not
-- enough to redirect or re-key their notifications. Ten devices per person.
create or replace function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); v_sub push_subscriptions%rowtype;
begin
  if me is null or not exists (select 1 from profiles where id = me) then raise exception 'Sign in first'; end if;
  if not public.push_endpoint_allowed(p_endpoint)
     or coalesce(char_length(p_p256dh), 0) not between 1 and 300
     or coalesce(char_length(p_auth), 0) not between 1 and 300 then
    raise exception 'Invalid push subscription';
  end if;
  perform 1 from profiles where id = me for update; -- one save at a time per person
  select * into v_sub from push_subscriptions where endpoint = p_endpoint for update;
  if v_sub.id is not null then
    if v_sub.user_id <> me and (v_sub.p256dh <> p_p256dh or v_sub.auth <> p_auth) then
      raise exception 'Invalid push subscription';
    end if;
    update push_subscriptions set user_id = me, p256dh = p_p256dh, auth = p_auth, created_at = now()
    where id = v_sub.id;
  else
    insert into push_subscriptions (user_id, endpoint, p256dh, auth)
    values (me, p_endpoint, p_p256dh, p_auth)
    on conflict (endpoint) do nothing;
    if not found then raise exception 'Invalid push subscription'; end if; -- lost a race for the endpoint
  end if;
  delete from push_subscriptions
  where user_id = me
    and id in (select id from push_subscriptions where user_id = me
               order by created_at desc, id offset 10);
end $$;

-- ---------------------------------------------------------------------------
-- 6. go_live keeps the new owner's own devices
-- ---------------------------------------------------------------------------
-- Unchanged from 20261130000017 except for the push_subscriptions delete.
create or replace function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
  seed_hub constant uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  v_email text := lower(trim(coalesce(p_owner_email, '')));
  v_owner uuid; v_confirmed timestamptz; n int;
begin
  perform pg_advisory_xact_lock(784121);
  if v_email = '' or v_email like '%@clearsweep.demo' then
    raise exception 'Give the email address of the real owner account';
  end if;
  select count(*) into n from auth.users where lower(email) = v_email;
  if n = 0 then raise exception 'No account found for %. Sign up in the app first.', v_email; end if;
  if n > 1 then raise exception 'More than one account uses %', v_email; end if;
  select id, email_confirmed_at into v_owner, v_confirmed from auth.users where lower(email) = v_email;
  if v_confirmed is null then
    raise exception 'The account for % has not confirmed its email address yet', v_email;
  end if;

  if (select live from app_settings where id = 1) then
    if exists (select 1 from profiles where id = v_owner and role = 'owner') then return; end if;
    raise exception 'This database is already live with a different owner';
  end if;

  delete from jobs where customer_id = any (demo_ids);
  update jobs set crew_id = null, status = 'open', accepted_at = null
   where crew_id is not null and status not in ('completed', 'cancelled');
  delete from crew_invites where true;
  delete from auth.users where id = any (demo_ids) and email like '%@clearsweep.demo';
  update profiles set role = 'customer', crew_active = true, online = false
   where role <> 'customer' and id <> v_owner;

  delete from hubs where id <> seed_hub;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (seed_hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true)
  on conflict (id) do update set name = excluded.name, operator = excluded.operator, address = excluded.address,
    lat = excluded.lat, lng = excluded.lng, free_radius_miles = excluded.free_radius_miles, active = true;
  update rate_card set (deep_base, base_sqft, base_bedrooms, base_bathrooms, per_100_sqft, extra_bedroom, extra_bathroom, flooring_pct, condition_mult, move_out_mult, maintenance_ratio, sqft_per_labor_hour, travel_free_miles, travel_per_mile, travel_cleaner_share, deposit_pct, cancel_free_hours, rush_hours, rush_pct, cleaner_pay_pct, auto_approve_hours, max_service_miles) = (default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default, default),
    updated_at = now(), updated_by = null
   where id = 1;

  -- Nothing written while the public demo accounts existed reaches a real person's bell or
  -- device, and the demo owner's private notes do not outlive the demo owner. The new owner's
  -- own devices stay: they turned notifications on before the switch and should not have to
  -- do it again.
  delete from notifications where true;
  delete from push_subscriptions where user_id is distinct from v_owner;
  delete from job_owner_notes where true;

  update app_settings set live = true where id = 1;
  update profiles set role = 'owner', crew_active = true where id = v_owner;
  if not found then raise exception 'The account for % has no profile', v_email; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Recurring visits are booked mid-morning in Detroit, not at 4 AM
-- ---------------------------------------------------------------------------
-- 15:00 UTC is 10 AM (EST) or 11 AM (EDT) in America/Detroit.
do $$
begin
  if to_regclass('cron.job') is not null and to_regprocedure('cron.unschedule(bigint)') is not null then
    execute 'select cron.unschedule(jobid) from cron.job where jobname = $1' using 'clearsweep-recurring';
  end if;
end $$;
select cron.schedule('clearsweep-recurring', '0 15 * * *', 'select public.generate_recurring_visits()');

-- ---------------------------------------------------------------------------
-- 8. Function privileges
-- ---------------------------------------------------------------------------
-- The new confirm_clean() is the only function here the app calls that did not already hold a
-- grant (create or replace keeps the grants of respond_scope_adjustment, reschedule_job and
-- save_push_subscription).
grant execute on function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) to authenticated;
-- No API role: arrival_window_ok, push_endpoint_allowed, jobs_close_scope_requests,
-- confirm_clean_base.
