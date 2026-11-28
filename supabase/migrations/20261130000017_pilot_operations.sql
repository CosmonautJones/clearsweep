-- ClearSweep v0.5.0 — pilot operations: owner dispatch and job tools, recurring visits,
-- notifications (in-app rows + optional push / email hand-off).
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-phase2.md ("Database").
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 12 grants the app's RPCs.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column visit_weekday smallint
    constraint profiles_visit_weekday_range check (visit_weekday between 0 and 6),
  add column visit_window text
    constraint profiles_visit_window_check check (visit_window in ('morning', 'midday', 'afternoon', 'evening')),
  add column recurring_paused boolean not null default false,
  add column notify_email boolean not null default true,
  add column notify_push boolean not null default true;
comment on column public.profiles.visit_weekday is 'Preferred recurring-visit weekday, 0 = Sunday … 6 = Saturday';
comment on column public.profiles.visit_window is 'Preferred arrival window (America/Detroit): morning 8–11, midday 11–14, afternoon 14–17, evening 17–20';

-- The visit preference changes only through set_visit_preference(); the two delivery switches
-- are ordinary self-service settings.
grant update (notify_email, notify_push) on public.profiles to authenticated;

alter table public.subscription_plans
  add column cadence_days integer not null default 28
    constraint subscription_plans_cadence_days_check check (cadence_days between 1 and 366);
update public.subscription_plans
   set cadence_days = case id when 'essential' then 28 when 'plus' then 14 when 'premium' then 7 end
 where id in ('essential', 'plus', 'premium');

alter table public.jobs add column auto_generated boolean not null default false;

-- ---------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------
-- The owner's private note on a job. Never visible to the customer or the cleaner.
create table public.job_owner_notes (
  job_id uuid primary key references public.jobs (id) on delete cascade,
  note text not null check (char_length(note) between 1 and 2000),
  updated_at timestamptz not null default now()
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  job_id uuid references public.jobs (id) on delete cascade,
  kind text not null,
  title text not null check (char_length(title) between 1 and 80),
  body text not null check (char_length(body) <= 240),
  channels text[] not null check (channels <@ array['inapp', 'push', 'email']),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  delivered_at timestamptz,
  delivery_error text
);
create index notifications_user_created_idx on public.notifications (user_id, created_at desc);
create index notifications_job_idx on public.notifications (job_id);
create index notifications_undelivered_idx on public.notifications (created_at) where delivered_at is null;
-- "Once" for the two reminders sent by notify_due().
create unique index notifications_once_idx on public.notifications (user_id, job_id, kind)
  where kind in ('review_reminder', 'visit_reminder');

-- Web-push endpoints. No API role reads this table; the dispatch route uses the service role.
create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id, created_at);

alter table public.job_owner_notes enable row level security;
alter table public.notifications enable row level security;
alter table public.push_subscriptions enable row level security;

revoke all on public.job_owner_notes, public.notifications, public.push_subscriptions from anon, authenticated, public;
grant select on public.job_owner_notes, public.notifications to authenticated;
grant select, update on public.notifications to service_role;
grant select, delete on public.push_subscriptions to service_role;

create policy job_owner_notes_owner_read on public.job_owner_notes for select to authenticated
  using ((select public.is_owner()));
create policy notifications_read_own on public.notifications for select to authenticated
  using (user_id = (select auth.uid()));
-- push_subscriptions: RLS on and no policy, so nothing is readable even if a grant slips in.

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications') then
    alter publication supabase_realtime add table public.notifications;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Notifications: the writer and its wording helpers (internal)
-- ---------------------------------------------------------------------------
-- The only writer of notifications. It never raises: a notification must not be able to block
-- a booking. A recipient whose profile is gone (account being deleted) is skipped.
create function public.notify(
  p_user uuid, p_kind text, p_title text, p_body text, p_job uuid,
  p_channels text[] default '{inapp,push,email}'
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_kind is null then return; end if;
  insert into notifications (user_id, job_id, kind, title, body, channels)
  select p_user, p_job, p_kind, left(coalesce(nullif(btrim(p_title), ''), 'ClearSweep'), 80),
         left(coalesce(p_body, ''), 240), coalesce(p_channels, '{inapp,push,email}')
  where exists (select 1 from profiles where id = p_user)
    and (p_job is null or exists (select 1 from jobs where id = p_job))
  on conflict do nothing;
exception when others then
  raise warning 'clearsweep: notification % not written (%)', p_kind, sqlerrm;
end $$;

-- "Tue, Dec 1 at 9:00 AM" in the business's time zone.
create function public.notify_when(p_at timestamptz) returns text
language sql stable set search_path = public as $$
  select to_char(p_at at time zone 'America/Detroit', 'Dy, Mon FMDD "at" FMHH12:MI AM');
$$;

create function public.notify_job_label(p_booking_type text, p_tier text) returns text
language sql immutable set search_path = public as $$
  select case when p_tier = 'move_out' then 'move-out clean'
              when p_tier = 'deep' then 'deep clean'
              when p_booking_type = 'subscription_maintenance' then 'maintenance clean'
              else 'standard clean' end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Notification triggers
-- ---------------------------------------------------------------------------
-- Written by triggers so that no code path (RPC, cron, SQL editor) can forget them. Bodies
-- never carry entry notes, street addresses or message text; payout figures go to the
-- cleaner only.
create function public.jobs_notify_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_label text; v_when text; v_customer text; r record;
begin
  begin
    v_label := public.notify_job_label(new.booking_type, new.service_tier);
    v_when := public.notify_when(new.scheduled_window);
    if new.status = 'open' then
      select full_name into v_customer from profiles where id = new.customer_id;
      for r in select id from profiles where role = 'crew' and crew_active order by id loop
        perform public.notify(r.id, 'job_available', 'New clean available',
          format('A %s on %s is open. Claim it in the app.', v_label, v_when), new.id, '{inapp,push}');
      end loop;
      for r in select id from profiles where role = 'owner' order by id loop
        perform public.notify(r.id, 'job_booked',
          case when new.auto_generated then 'Recurring visit scheduled' else 'New booking' end,
          format(case when new.auto_generated then 'A %2$s for %1$s was scheduled for %3$s.'
                      else '%1$s booked a %2$s for %3$s.' end,
                 coalesce(nullif(v_customer, ''), 'A customer'), v_label, v_when), new.id);
      end loop;
    end if;
    if new.auto_generated then
      perform public.notify(new.customer_id, 'visit_scheduled', 'Your next visit is scheduled',
        format('Your regular clean is set for %s. You can change the time in the app.', v_when), new.id);
    end if;
  exception when others then
    raise warning 'clearsweep: job notifications skipped (%)', sqlerrm;
  end;
  return null;
end $$;

create function public.jobs_notify_update() returns trigger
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

    -- Cancelled: by the customer (cancel_job), or by the owner (owner_cancel_job, no-show).
    if new.status = 'cancelled' and old.status <> 'cancelled' then
      perform public.notify(new.crew_id, 'job_cancelled', 'A clean was cancelled',
        format('The %s on %s was cancelled.', v_label, v_when), new.id);
      if not v_actor_owner then
        for r in select id from profiles where role = 'owner' order by id loop
          perform public.notify(r.id, 'job_cancelled', 'A clean was cancelled',
            format('%s cancelled the %s on %s.', v_customer, v_label, v_when), new.id);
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

create function public.scope_notify() returns trigger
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
    elsif old.status = 'pending' and new.status in ('approved', 'rejected') then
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

-- Chat: tell the other participant, at most once per 10 minutes while they have not read it.
-- The message text is never copied into the notification (it may hold a door code).
create function public.messages_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; v_to uuid; v_from text;
begin
  begin
    select * into j from jobs where id = new.job_id;
    if new.sender_id = j.customer_id then v_to := j.crew_id;
    elsif new.sender_id = j.crew_id then v_to := j.customer_id;
    end if;
    if v_to is null or v_to = new.sender_id then return null; end if;
    if exists (select 1 from notifications n
               where n.user_id = v_to and n.job_id = j.id and n.kind = 'new_message'
                 and n.read_at is null and n.created_at > now() - interval '10 minutes') then
      return null;
    end if;
    select coalesce(nullif(full_name, ''), 'Someone') into v_from from profiles where id = new.sender_id;
    perform public.notify(v_to, 'new_message', 'New message',
      format('%s sent you a message about the clean on %s.', coalesce(v_from, 'Someone'), public.notify_when(j.scheduled_window)),
      j.id, '{inapp,push}');
  exception when others then
    raise warning 'clearsweep: message notification skipped (%)', sqlerrm;
  end;
  return null;
end $$;

create trigger jobs_notify_insert after insert on public.jobs
  for each row execute function public.jobs_notify_insert();
create trigger jobs_notify_update after update on public.jobs
  for each row
  when (old.status is distinct from new.status or old.crew_id is distinct from new.crew_id
        or old.scheduled_window is distinct from new.scheduled_window
        or old.scheduled_end is distinct from new.scheduled_end)
  execute function public.jobs_notify_update();
create trigger scope_notify_insert after insert on public.scope_adjustments
  for each row execute function public.scope_notify();
create trigger scope_notify_update after update on public.scope_adjustments
  for each row when (old.status is distinct from new.status) execute function public.scope_notify();
create trigger messages_notify after insert on public.messages
  for each row execute function public.messages_notify();

-- ---------------------------------------------------------------------------
-- 5. Notifications: reading, reminders, push subscriptions
-- ---------------------------------------------------------------------------
create function public.mark_notifications_read(p_ids uuid[] default null) returns integer
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update notifications set read_at = now()
  where user_id = auth.uid() and read_at is null and (p_ids is null or id = any (p_ids));
  get diagnostics n = row_count;
  return n;
end $$;

-- Cron, every 10 minutes. Each reminder goes out once per person and job
-- (notifications_once_idx); returns how many were written.
create function public.notify_due() returns integer
language plpgsql security definer set search_path = public as $$
declare j record; n int := 0; k int;
begin
  for j in
    select id, customer_id, auto_approve_at from jobs
    where status = 'pending_review' and auto_approve_at > now() and auto_approve_at <= now() + interval '4 hours'
    order by id
  loop
    if not exists (select 1 from notifications where user_id = j.customer_id and job_id = j.id and kind = 'review_reminder') then
      perform public.notify(j.customer_id, 'review_reminder', 'Reminder: review your clean',
        format('Your clean is approved automatically on %s unless you review it first.', public.notify_when(j.auto_approve_at)), j.id);
      select count(*) into k from notifications where user_id = j.customer_id and job_id = j.id and kind = 'review_reminder';
      n := n + k;
    end if;
  end loop;
  for j in
    select id, customer_id, crew_id, scheduled_window, booking_type, service_tier from jobs
    where status = 'accepted' and scheduled_window > now() and scheduled_window <= now() + interval '24 hours'
    order by id
  loop
    if not exists (select 1 from notifications where user_id = j.customer_id and job_id = j.id and kind = 'visit_reminder') then
      perform public.notify(j.customer_id, 'visit_reminder', 'Your clean is coming up',
        format('Your %s is scheduled for %s.', public.notify_job_label(j.booking_type, j.service_tier), public.notify_when(j.scheduled_window)), j.id);
      select count(*) into k from notifications where user_id = j.customer_id and job_id = j.id and kind = 'visit_reminder';
      n := n + k;
    end if;
    if j.crew_id is not null
       and not exists (select 1 from notifications where user_id = j.crew_id and job_id = j.id and kind = 'visit_reminder') then
      perform public.notify(j.crew_id, 'visit_reminder', 'Upcoming clean',
        format('You have a %s on %s.', public.notify_job_label(j.booking_type, j.service_tier), public.notify_when(j.scheduled_window)), j.id);
      select count(*) into k from notifications where user_id = j.crew_id and job_id = j.id and kind = 'visit_reminder';
      n := n + k;
    end if;
  end loop;
  return n;
end $$;

-- Upsert by endpoint: a browser that signs in as somebody else moves its subscription to them.
-- Ten devices per person; the oldest gives way to the newest.
create function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is null or not exists (select 1 from profiles where id = me) then raise exception 'Sign in first'; end if;
  if p_endpoint is null or left(p_endpoint, 8) <> 'https://' or char_length(p_endpoint) not between 12 and 2000
     or p_endpoint ~ '[[:space:]]'
     or coalesce(char_length(p_p256dh), 0) not between 1 and 300
     or coalesce(char_length(p_auth), 0) not between 1 and 300 then
    raise exception 'Invalid push subscription';
  end if;
  perform 1 from profiles where id = me for update; -- one save at a time per person
  insert into push_subscriptions (user_id, endpoint, p256dh, auth)
  values (me, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
  delete from push_subscriptions
  where user_id = me
    and id in (select id from push_subscriptions where user_id = me
               order by created_at desc, id offset 10);
end $$;

create function public.delete_push_subscription(p_endpoint text) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
end $$;

-- ---------------------------------------------------------------------------
-- 6. Dispatch: the owner assigns, cleaners still claim (accept_job is unchanged)
-- ---------------------------------------------------------------------------
create function public.assign_job(p_job_id uuid, p_crew_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean has already started'; end if;
  if p_crew_id is null then
    update jobs set crew_id = null, status = 'open', accepted_at = null
    where id = v_job.id and (crew_id is not null or status <> 'open');
    return;
  end if;
  -- Share lock: set_crew_active() cannot deactivate this cleaner between the check and the write.
  perform 1 from profiles where id = p_crew_id and role = 'crew' and crew_active for share;
  if not found then raise exception 'Choose an active crew member'; end if;
  update jobs set crew_id = p_crew_id, status = 'accepted', accepted_at = now()
  where id = v_job.id and (crew_id is distinct from p_crew_id or status <> 'accepted');
end $$;

create function public.release_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update jobs set crew_id = null, status = 'open', accepted_at = null
  where id = p_job_id and crew_id = auth.uid() and status = 'accepted';
  if not found then raise exception 'You can only hand back a clean before it starts'; end if;
end $$;

create function public.list_assignable_crew()
returns table (id uuid, full_name text, online boolean, active_jobs integer)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return query
    select p.id, p.full_name, p.online,
           (select count(*)::integer from jobs j
            where j.crew_id = p.id and j.status not in ('completed', 'cancelled'))
    from profiles p
    where p.role = 'crew' and p.crew_active
    order by p.full_name, p.id;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Owner tools: reschedule, cancel, no-show, private note
-- ---------------------------------------------------------------------------
-- The owner may move any open / accepted clean. The customer may move their own while both
-- the current window (free-cancellation hours quoted at booking) and the new one (rush hours)
-- are far enough away. The price and the assigned cleaner do not change.
create function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null or not (v_owner or v_job.customer_id = auth.uid()) then
    raise exception 'Not your job';
  end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be rescheduled'; end if;
  if p_window is null or p_window <= now() or p_end is null or p_end <= p_window then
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

-- Shared by owner_cancel_job() and report_no_show(): the money side is exactly cancel_job()'s.
-- The caller holds the row lock on the job.
create function public.owner_close_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  insert into payments (job_id, customer_id, amount, kind)
  values (v_job.id, v_job.customer_id, case when p_refund then -v_job.deposit_amount else v_job.deposit_amount end,
          case when p_refund then 'refund' else 'forfeit' end);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason, auto_approve_at = null
  where id = v_job.id;
  return jsonb_build_object('refunded', p_refund, 'deposit', v_job.deposit_amount);
end $$;

create function public.owner_cancel_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.id is null then raise exception 'Job not found'; end if;
  if v_job.status in ('completed', 'cancelled') then raise exception 'This clean is already finished or cancelled'; end if;
  if p_refund is null then raise exception 'Choose whether to refund the deposit'; end if;
  return public.owner_close_job(v_job.id, p_refund, nullif(left(btrim(coalesce(p_reason, '')), 500), ''));
end $$;

create function public.report_no_show(p_job_id uuid, p_who text) returns void
language plpgsql security definer set search_path = public as $$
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
    v_line := 'Crew no-show: ' || coalesce((select nullif(full_name, '') from profiles where id = v_job.crew_id), 'unknown');
    insert into job_owner_notes (job_id, note) values (v_job.id, v_line)
    on conflict (job_id) do update
      set note = left(job_owner_notes.note, 2000 - char_length(excluded.note) - 1) || E'\n' || excluded.note,
          updated_at = now();
    update jobs set crew_id = null, status = 'open', accepted_at = null where id = v_job.id;
  else
    if v_job.status not in ('accepted', 'in_progress') then
      raise exception 'A customer no-show can only be reported on an assigned or started clean';
    end if;
    perform public.owner_close_job(v_job.id, false, 'Customer no-show');
  end if;
end $$;

create function public.set_owner_note(p_job_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare v_note text := nullif(btrim(coalesce(p_note, ''), E' \t\r\n'), '');
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if not exists (select 1 from jobs where id = p_job_id) then raise exception 'Job not found'; end if;
  if v_note is null then
    delete from job_owner_notes where job_id = p_job_id;
    return;
  end if;
  if char_length(v_note) > 2000 then raise exception 'Notes are limited to 2000 characters'; end if;
  insert into job_owner_notes (job_id, note) values (p_job_id, v_note)
  on conflict (job_id) do update set note = excluded.note, updated_at = now();
end $$;

-- ---------------------------------------------------------------------------
-- 8. Recurring visits
-- ---------------------------------------------------------------------------
-- NULL for p_weekday / p_window keeps the stored value (so pause / resume needs nothing else).
create function public.set_visit_preference(p_weekday smallint, p_window text, p_paused boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from profiles
                 where id = auth.uid() and role = 'customer' and subscription_status = 'active') then
    raise exception 'This needs an active subscription';
  end if;
  if p_weekday is not null and p_weekday not between 0 and 6 then raise exception 'Choose a day of the week'; end if;
  if p_window is not null and p_window not in ('morning', 'midday', 'afternoon', 'evening') then
    raise exception 'Choose a time of day';
  end if;
  update profiles set visit_weekday = coalesce(p_weekday, visit_weekday),
                      visit_window = coalesce(p_window, visit_window),
                      recurring_paused = coalesce(p_paused, false)
  where id = auth.uid();
end $$;

-- The later of (last visit + cadence) and (today + 3 days), moved forward to the weekday.
create function public.next_visit_date(p_last date, p_cadence_days integer, p_weekday integer, p_today date) returns date
language sql immutable set search_path = public as $$
  select d + ((p_weekday - extract(dow from d)::integer + 7) % 7)
  from (select greatest(p_last + p_cadence_days, p_today + 3) as d) s;
$$;

-- Cron, daily. Books the next maintenance visit for every active subscriber who has a visit
-- preference, is not paused, has a completed baseline and has no upcoming maintenance visit,
-- once that visit is within 14 days. Runs with no signed-in user, so it writes the job, its
-- rooms and the deposit itself instead of going through confirm_clean() / book_clean().
-- A visit the customer (or owner) cancelled keeps its place in the cadence: the next run does
-- not book the same visit again.
create function public.generate_recurring_visits() returns integer
language plpgsql security definer set search_path = public as $$
declare
  tz constant text := 'America/Detroit';
  v_today date := (now() at time zone tz)::date;
  c record; me profiles%rowtype; b jobs%rowtype; q jsonb;
  v_cadence integer; v_last date; v_date date; v_start timestamp; w timestamptz; e timestamptz;
  v_job uuid; n integer := 0;
begin
  perform pg_advisory_xact_lock(784122); -- cron and the owner's button never overlap
  for c in
    select p.id from profiles p
    where p.role = 'customer' and p.subscription_status = 'active' and not p.recurring_paused
      and p.visit_weekday is not null and p.visit_window is not null and p.baseline_job_id is not null
    order by p.id
  loop
    begin
      -- Same row lock book_clean() takes: a booking in flight finishes first.
      select * into me from profiles where id = c.id for update;
      select cadence_days into v_cadence from subscription_plans where id = me.subscription_plan;
      select * into b from jobs where id = me.baseline_job_id and customer_id = me.id and status = 'completed';
      continue when me.role <> 'customer' or me.subscription_status <> 'active' or me.recurring_paused
                 or me.visit_weekday is null or me.visit_window is null
                 or v_cadence is null or b.id is null
                 or me.lat is null or me.lng is null or coalesce(btrim(me.address), '') = '';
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

      -- No window is passed to the quote: a visit nobody asked to hurry never carries a rush fee.
      q := public.compute_quote('subscription_maintenance', 'standard',
             coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms),
             coalesce(me.home_bathrooms, b.bathrooms), coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'),
             'light', me.lat, me.lng, null, me.subscription_plan);
      continue when (q ->> 'serviceable')::boolean is not true;

      insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
        estimated_price, estimated_duration_mins, crew_payout, credits_redeemed, address, lat, lng,
        hub_id, distance_miles, clean_subtotal, travel_fee, travel_fee_cleaner, rush, rush_fee, deposit_amount,
        sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, auto_generated)
      values (me.id, 'subscription_maintenance', q ->> 'tier', w, e,
        (q ->> 'total')::numeric, round((q ->> 'labor_hours')::numeric * 60), (q ->> 'crew_payout')::numeric, 0,
        me.address, me.lat, me.lng,
        nullif(q ->> 'hub_id', '')::uuid, (q ->> 'distance_miles')::numeric, (q ->> 'clean_subtotal')::numeric,
        (q ->> 'travel_fee')::numeric, (q ->> 'travel_fee_cleaner')::numeric, (q ->> 'rush')::boolean, (q ->> 'rush_fee')::numeric,
        (q ->> 'deposit')::numeric,
        coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms), coalesce(me.home_bathrooms, b.bathrooms),
        coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'), 'light',
        (q ->> 'labor_hours')::numeric, me.subscription_plan, q, true)
      returning id into v_job;

      -- Photo values are references already stored on the baseline job; they are copied as is
      -- and stay viewable through can_view_photo() because this job now references them.
      insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_photo_url)
      select v_job, r.room_name, r.sort_order, r.room_type, public.room_checkpoints(r.room_type, 'standard'),
             coalesce(r.crew_after_photo_url, r.customer_photo_url)
      from job_rooms r where r.job_id = b.id order by r.sort_order, r.id;

      insert into payments (job_id, customer_id, amount, kind)
      values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit');
      n := n + 1;
    exception when others then
      -- One customer's bad data must not stop everybody else's visits.
      raise warning 'clearsweep: recurring visit for % skipped (%)', c.id, sqlerrm;
    end;
  end loop;
  return n;
end $$;

create function public.generate_recurring_now() returns integer
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return public.generate_recurring_visits();
end $$;

-- ---------------------------------------------------------------------------
-- 9. Delivery hand-off (push / email are sent by the app's /api/notify/dispatch route)
-- ---------------------------------------------------------------------------
-- Schema `private` is not exposed by the API and no API role may use it.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table private.notify_config (
  id integer primary key check (id = 1),
  dispatch_url text,
  secret text
);
revoke all on private.notify_config from public, anon, authenticated;

-- Run from the SQL editor:  select private.set_notify_config('https://<app>/api/notify/dispatch', '<NOTIFY_SECRET>');
-- Both NULL switches the hand-off off again.
create function private.set_notify_config(p_url text, p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_url is null and p_secret is null then
    delete from private.notify_config where id = 1;
    return;
  end if;
  if p_url is null or p_url !~ '^https://[^[:space:]]+$' then
    raise exception 'The dispatch URL must start with https://';
  end if;
  if p_secret is null or char_length(p_secret) < 16 then
    raise exception 'Use a secret of at least 16 characters';
  end if;
  insert into private.notify_config (id, dispatch_url, secret) values (1, p_url, p_secret)
  on conflict (id) do update set dispatch_url = excluded.dispatch_url, secret = excluded.secret;
end $$;

-- Asks the app to deliver what is waiting. Does nothing (and never raises) unless the config
-- row is set and pg_net is installed; net.http_post is reached through dynamic SQL so this
-- migration applies without the extension. True when a request was queued.
create function private.kick_dispatch() returns boolean
language plpgsql security definer set search_path = '' as $$
declare cfg private.notify_config%rowtype;
begin
  select * into cfg from private.notify_config where id = 1;
  if cfg.dispatch_url is null or cfg.secret is null or to_regnamespace('net') is null then
    return false;
  end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3)'
    using cfg.dispatch_url,
          jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', cfg.secret),
          '{}'::jsonb;
  return true;
exception when others then
  raise warning 'clearsweep: notification hand-off failed (%)', sqlerrm;
  return false;
end $$;

-- Statement-level: one request per transaction is enough, the route drains everything waiting.
create function private.notifications_kick() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_xid text := pg_catalog.pg_current_xact_id()::text;
begin
  if current_setting('clearsweep.dispatch_xid', true) is distinct from v_xid then
    if private.kick_dispatch() then
      perform set_config('clearsweep.dispatch_xid', v_xid, true);
    end if;
  end if;
  return null;
exception when others then
  return null;
end $$;

-- Cron, every 5 minutes: retry while something from the last day is still undelivered.
create function private.flush_notifications() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.notifications
             where delivered_at is null and created_at < now() - interval '1 minute'
               and created_at > now() - interval '24 hours') then
    return private.kick_dispatch();
  end if;
  return false;
end $$;

revoke all on function private.set_notify_config(text, text), private.kick_dispatch(),
  private.notifications_kick(), private.flush_notifications() from public, anon, authenticated;

create trigger notifications_kick after insert on public.notifications
  for each statement execute function private.notifications_kick();

-- ---------------------------------------------------------------------------
-- 10. Demo reset and go-live clean-up
-- ---------------------------------------------------------------------------
create or replace function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  c_priya uuid := '55555555-5555-4555-8555-555555555555';
  c_owner uuid := '66666666-6666-4666-8666-666666666666';
  c_new uuid := '77777777-7777-4777-8777-777777777777';
  demo_ids uuid[];
begin
  demo_ids := array[c_alex, c_crew, c_maria, c_dev, c_priya, c_owner, c_new];
  -- A database finalised with go_live() is never a demo, whoever is asking.
  if (select live from app_settings where id = 1) is distinct from false then
    raise exception 'Demo account required';
  end if;
  if auth.uid() is null or not (auth.uid() = any (demo_ids)) then
    raise exception 'Demo account required';
  end if;
  perform pg_advisory_xact_lock(784121); -- the lock reset_demo_seed() takes
  delete from crew_invites where invited_by = c_owner;
  update profiles set role = 'customer', crew_active = true
  where id in (c_alex, c_maria, c_dev, c_priya, c_new) and (role <> 'customer' or not crew_active);
  update profiles set role = 'crew', crew_active = true where id = c_crew;
  perform public.reset_demo_seed();

  -- Phase 2 state. Seeding the open jobs has just notified every cleaner and the owner; a
  -- fresh demo starts with an empty bell. The only owner of a demo database is the demo owner,
  -- so every owner note is a demo note.
  delete from notifications
  where user_id = any (demo_ids)
     or job_id in (select id from jobs where customer_id = any (demo_ids));
  delete from job_owner_notes where true;
  update profiles set visit_weekday = null, visit_window = null, recurring_paused = false,
                      notify_email = true, notify_push = true
  where id = any (demo_ids);
  update profiles set visit_weekday = 2, visit_window = 'morning' where id = c_alex;
end $$;

-- Unchanged from 20261129000016 except for the three deletes before the switch.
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
  -- device, and the demo owner's private notes do not outlive the demo owner.
  delete from notifications where true;
  delete from push_subscriptions where true;
  delete from job_owner_notes where true;

  update app_settings set live = true where id = 1;
  update profiles set role = 'owner', crew_active = true where id = v_owner;
  if not found then raise exception 'The account for % has no profile', v_email; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 11. Schedules (pg_cron, enabled in 20261127000008)
-- ---------------------------------------------------------------------------
-- cron.schedule() replaces a job of the same name on current pg_cron; older versions add a
-- second one, so drop any existing job first where the catalog is available.
do $$
declare v_name text;
begin
  if to_regclass('cron.job') is not null and to_regprocedure('cron.unschedule(bigint)') is not null then
    foreach v_name in array array['clearsweep-recurring', 'clearsweep-notify-due', 'clearsweep-notify-flush'] loop
      execute 'select cron.unschedule(jobid) from cron.job where jobname = $1' using v_name;
    end loop;
  end if;
end $$;
select cron.schedule('clearsweep-recurring', '0 9 * * *', 'select public.generate_recurring_visits()');
select cron.schedule('clearsweep-notify-due', '*/10 * * * *', 'select public.notify_due()');
select cron.schedule('clearsweep-notify-flush', '*/5 * * * *', 'select private.flush_notifications()');

-- ---------------------------------------------------------------------------
-- 12. Function privileges
-- ---------------------------------------------------------------------------
-- Everything above was created closed (default privileges + clearsweep_lock_new_function).
-- These are the functions the app calls; nothing is granted to anon.
grant execute on function public.assign_job(uuid, uuid) to authenticated;
grant execute on function public.release_job(uuid) to authenticated;
grant execute on function public.list_assignable_crew() to authenticated;
grant execute on function public.reschedule_job(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function public.owner_cancel_job(uuid, boolean, text) to authenticated;
grant execute on function public.report_no_show(uuid, text) to authenticated;
grant execute on function public.set_owner_note(uuid, text) to authenticated;
grant execute on function public.set_visit_preference(smallint, text, boolean) to authenticated;
grant execute on function public.generate_recurring_now() to authenticated;
grant execute on function public.mark_notifications_read(uuid[]) to authenticated;
grant execute on function public.save_push_subscription(text, text, text) to authenticated;
grant execute on function public.delete_push_subscription(text) to authenticated;
-- No API role: notify, notify_when, notify_job_label, notify_due, next_visit_date,
-- generate_recurring_visits, owner_close_job, the trigger functions and everything in `private`.
