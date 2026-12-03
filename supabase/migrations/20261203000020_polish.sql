-- ClearSweep v0.7.0 — polish after the first live run: cleaner vetting, card removal, an
-- owner-set booking horizon, invite emails.
--
-- Contract: docs/superpowers/specs/2026-12-03-clearsweep-polish-0.7.md (section A) and
-- docs/superpowers/specs/polish-db-interface.md (what the routes and the UI call).
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 9 grants them.
--
-- Rules this migration keeps:
--   * with the defaults (require_crew_vetting = false, max_days_ahead = 90, payments_mode =
--     'simulated') every existing RPC answers as before, except that a window more than 90
--     days out (it was 120) is refused with the new message;
--   * existing rows need nothing: no cleaner has a vetting row until the owner saves one, no
--     invite counts as emailed, the rate card gets the default horizon;
--   * the owner's vetting note never leaves the owner: the table is owner-read by RLS and
--     job_cleaner_badges() does not select it.

-- ---------------------------------------------------------------------------
-- 1. Columns and tables
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column require_crew_vetting boolean not null default false;
comment on column public.app_settings.require_crew_vetting is 'When true a cleaner can claim or be assigned a clean only with ID and background checks on file';

alter table public.rate_card
  add column max_days_ahead integer not null default 90
    constraint rate_card_max_days_ahead_range check (max_days_ahead between 14 and 365);
comment on column public.rate_card.max_days_ahead is 'Customers can book this many calendar days ahead (America/Detroit dates), today + N inclusive';

alter table public.crew_invites
  add column emailed_at timestamptz,
  add column email_count integer not null default 0;

create table public.crew_vetting (
  crew_id uuid primary key references public.profiles (id) on delete cascade,
  id_checked boolean not null default false,
  background_checked boolean not null default false,
  insured boolean not null default false,
  note text constraint crew_vetting_note_len check (char_length(note) <= 500),
  checked_by uuid references public.profiles (id) on delete set null,
  checked_at timestamptz not null default now()
);
create index crew_vetting_checked_by_idx on public.crew_vetting (checked_by);

alter table public.crew_vetting enable row level security;
revoke all on public.crew_vetting from anon, authenticated, public;
grant select on public.crew_vetting to authenticated;
-- The owner only. Customers and cleaners (their own row included) read nothing here; what
-- they may know comes from job_cleaner_badges().
create policy crew_vetting_owner_read on public.crew_vetting for select to authenticated
  using ((select public.is_owner()));

-- ---------------------------------------------------------------------------
-- 2. Internal helpers (schema private: not exposed, no API role may use it)
-- ---------------------------------------------------------------------------
create function private.vetting_required() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select require_crew_vetting from public.app_settings where id = 1), false);
$$;

-- Cleared = both checks the gate asks for. Insurance is information only.
create function private.crew_cleared(p_crew uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.crew_vetting
                 where crew_id = p_crew and id_checked and background_checked);
$$;

-- The owner's view of one cleaner's checklist; all false when nothing was ever saved.
create function private.vetting_json(p_crew uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
           'id_checked', coalesce(v.id_checked, false),
           'background_checked', coalesce(v.background_checked, false),
           'insured', coalesce(v.insured, false),
           'note', v.note, 'checked_at', v.checked_at,
           'cleared', coalesce(v.id_checked and v.background_checked, false))
  from (select 1) one left join public.crew_vetting v on v.crew_id = p_crew;
$$;

create function private.max_days_ahead() returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce((select max_days_ahead from public.rate_card where id = 1), 90);
$$;

-- The booking horizon, in calendar days of the business time zone: the window may start on
-- any day up to today + N. A missing or infinite time is not this rule's to refuse.
create function private.within_horizon(p_window timestamptz) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_window is null or not isfinite(p_window)
         or (p_window at time zone 'America/Detroit')::date
            <= (now() at time zone 'America/Detroit')::date + private.max_days_ahead();
$$;

create function private.horizon_check(p_window timestamptz) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.within_horizon(p_window) then
    raise exception using errcode = 'CS009',
      message = format('Pick a date within the next %s days', private.max_days_ahead());
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Rate card: the booking horizon is an owner setting
-- ---------------------------------------------------------------------------
-- Unchanged from 20261129000016 except for max_days_ahead.
create or replace function public.validate_rate_card(p jsonb) returns void
language plpgsql immutable set search_path = public as $$
declare r record; v numeric; e record;
begin
  for r in select * from (values
      ('deep_base', 1, 100000), ('per_100_sqft', 0, 10000), ('extra_bedroom', 0, 10000),
      ('extra_bathroom', 0, 10000), ('travel_per_mile', 0, 1000), ('travel_free_miles', 0, 500),
      ('base_sqft', 100, 20000), ('base_bedrooms', 0, 20), ('base_bathrooms', 0, 20),
      ('sqft_per_labor_hour', 50, 5000), ('move_out_mult', 1, 5), ('maintenance_ratio', 0.05, 1),
      ('travel_cleaner_share', 0, 1), ('deposit_pct', 0, 1), ('rush_pct', 0, 2),
      ('cleaner_pay_pct', 0, 1), ('cancel_free_hours', 0, 720), ('rush_hours', 0, 720),
      ('auto_approve_hours', 1, 720), ('max_service_miles', 1, 500), ('max_days_ahead', 14, 365)
    ) as t(key, lo, hi)
  loop
    if p ? r.key and jsonb_typeof(p -> r.key) <> 'null' then
      begin
        v := (p ->> r.key)::numeric;
      exception when others then
        raise exception 'Rate card: % must be a number', r.key;
      end;
      if v is null or v < r.lo or v > r.hi then
        raise exception 'Rate card: % must be between % and %', r.key, r.lo, r.hi;
      end if;
      if r.key = 'max_days_ahead' and v <> trunc(v) then
        raise exception 'Rate card: % must be a whole number', r.key;
      end if;
    end if;
  end loop;
  if p ? 'flooring_pct' then
    if jsonb_typeof(p -> 'flooring_pct') <> 'object' then raise exception 'Rate card: flooring_pct is malformed'; end if;
    for e in select key, value from jsonb_each(p -> 'flooring_pct') loop
      if jsonb_typeof(e.value) <> 'number' or (e.value)::text::numeric not between 0 and 2 then
        raise exception 'Rate card: flooring surcharge for % must be between 0 and 2', e.key;
      end if;
    end loop;
  end if;
  if p ? 'condition_mult' then
    if jsonb_typeof(p -> 'condition_mult') <> 'object' then raise exception 'Rate card: condition_mult is malformed'; end if;
    for e in select key, value from jsonb_each(p -> 'condition_mult') loop
      if jsonb_typeof(e.value) <> 'number' or (e.value)::text::numeric not between 0.5 and 5 then
        raise exception 'Rate card: condition multiplier for % must be between 0.5 and 5', e.key;
      end if;
    end loop;
  end if;
end $$;

-- Unchanged from 20261129000016 except for max_days_ahead.
create or replace function public.update_rate_card(p jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  perform public.validate_rate_card(p);
  update rate_card set
    deep_base = coalesce((p ->> 'deep_base')::numeric, deep_base),
    base_sqft = coalesce((p ->> 'base_sqft')::int, base_sqft),
    base_bedrooms = coalesce((p ->> 'base_bedrooms')::int, base_bedrooms),
    base_bathrooms = coalesce((p ->> 'base_bathrooms')::int, base_bathrooms),
    per_100_sqft = coalesce((p ->> 'per_100_sqft')::numeric, per_100_sqft),
    extra_bedroom = coalesce((p ->> 'extra_bedroom')::numeric, extra_bedroom),
    extra_bathroom = coalesce((p ->> 'extra_bathroom')::numeric, extra_bathroom),
    flooring_pct = coalesce(p -> 'flooring_pct', flooring_pct),
    condition_mult = coalesce(p -> 'condition_mult', condition_mult),
    move_out_mult = coalesce((p ->> 'move_out_mult')::numeric, move_out_mult),
    maintenance_ratio = coalesce((p ->> 'maintenance_ratio')::numeric, maintenance_ratio),
    sqft_per_labor_hour = coalesce((p ->> 'sqft_per_labor_hour')::int, sqft_per_labor_hour),
    travel_free_miles = coalesce((p ->> 'travel_free_miles')::numeric, travel_free_miles),
    travel_per_mile = coalesce((p ->> 'travel_per_mile')::numeric, travel_per_mile),
    travel_cleaner_share = coalesce((p ->> 'travel_cleaner_share')::numeric, travel_cleaner_share),
    deposit_pct = coalesce((p ->> 'deposit_pct')::numeric, deposit_pct),
    cancel_free_hours = coalesce((p ->> 'cancel_free_hours')::int, cancel_free_hours),
    rush_hours = coalesce((p ->> 'rush_hours')::int, rush_hours),
    rush_pct = coalesce((p ->> 'rush_pct')::numeric, rush_pct),
    cleaner_pay_pct = coalesce((p ->> 'cleaner_pay_pct')::numeric, cleaner_pay_pct),
    auto_approve_hours = coalesce((p ->> 'auto_approve_hours')::int, auto_approve_hours),
    max_service_miles = coalesce((p ->> 'max_service_miles')::numeric, max_service_miles),
    max_days_ahead = coalesce((p ->> 'max_days_ahead')::numeric::int, max_days_ahead),
    updated_at = now(), updated_by = auth.uid()
  where id = 1;
end $$;

-- The wizard gets the horizon with every quote, next to max_service_miles. Added here and not
-- in compute_quote() so that the quote stored on a job keeps the keys it has always had.
create or replace function public.quote_job(
  p_booking_type text, p_tier text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_lat double precision, p_lng double precision,
  p_scheduled_window timestamptz default null, p_plan text default null
) returns jsonb
language sql stable security definer set search_path = public as $$
  select public.compute_quote(p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
           p_lat, p_lng, p_scheduled_window,
           coalesce(p_plan, (select subscription_plan from profiles where id = auth.uid())))
         || jsonb_build_object('max_days_ahead', private.max_days_ahead());
$$;

-- ---------------------------------------------------------------------------
-- 4. Booking horizon: one rule for booking, paid checkout and rescheduling
-- ---------------------------------------------------------------------------
-- The fixed 120 days of 20261130000018 become the owner's setting. Every caller of this
-- function is therefore inside the horizon whether or not it asks private.horizon_check()
-- first for the plain message.
create or replace function public.arrival_window_ok(p_window timestamptz, p_end timestamptz) returns boolean
language sql stable set search_path = public as $$
  select coalesce(isfinite(p_window) and isfinite(p_end)
                  and p_window > now() and private.within_horizon(p_window)
                  and p_end - p_window between interval '1 hour' and interval '8 hours', false);
$$;

-- Unchanged from 20261130000018 except for the horizon message (owner and customer alike).
create or replace function public.reschedule_job(p_job_id uuid, p_window timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_owner boolean := public.is_owner(); v_rush integer;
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
  update jobs set scheduled_window = p_window, scheduled_end = p_end
  where id = v_job.id and (scheduled_window is distinct from p_window or scheduled_end is distinct from p_end);
  -- A reminder already sent for the old time must not stop the one for the new time.
  if p_window > now() + interval '24 hours' then
    delete from notifications where job_id = v_job.id and kind = 'visit_reminder';
  end if;
end $$;

-- confirm_clean_checked() is what confirm_clean() (simulated bookings) and
-- private.checkout_book() (pay_prepare_checkout / pay_finalize_checkout) both call. It is
-- wrapped, not rewritten: the body from 20261130000018 keeps working under a new name and the
-- horizon is checked first, in exactly the cases where that body looks at the window (a
-- customer, with a checkout reference, that has not already produced a booking), so every
-- other answer, a retried checkout included, is what it was.
alter function public.confirm_clean_checked(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  rename to confirm_clean_window;
revoke execute on function public.confirm_clean_window(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  from public, anon, authenticated;

create function public.confirm_clean_checked(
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
    perform private.horizon_check(p_scheduled_window);
  end if;
  return public.confirm_clean_window(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

-- ---------------------------------------------------------------------------
-- 5. Cleaner vetting
-- ---------------------------------------------------------------------------
create function public.owner_set_crew_vetting(
  p_crew_id uuid, p_id_checked boolean, p_background_checked boolean, p_insured boolean, p_note text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_id_checked is null or p_background_checked is null or p_insured is null then
    raise exception 'Choose yes or no for each check';
  end if;
  if char_length(v_note) > 500 then raise exception 'Keep the note to 500 characters or fewer'; end if;
  -- Share lock: the role cannot change under the write.
  perform 1 from profiles where id = p_crew_id and role = 'crew' for share;
  if not found then raise exception 'Not a crew member'; end if;
  insert into crew_vetting (crew_id, id_checked, background_checked, insured, note, checked_by, checked_at)
  values (p_crew_id, p_id_checked, p_background_checked, p_insured, v_note, auth.uid(), now())
  on conflict (crew_id) do update set
    id_checked = excluded.id_checked, background_checked = excluded.background_checked,
    insured = excluded.insured, note = excluded.note,
    checked_by = excluded.checked_by, checked_at = excluded.checked_at;
  return private.vetting_json(p_crew_id);
end $$;

create function public.owner_set_require_vetting(p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_on is null then raise exception 'Choose on or off'; end if;
  update app_settings set require_crew_vetting = p_on where id = 1 and require_crew_vetting is distinct from p_on;
end $$;

-- What a customer (or the cleaner, or the owner) may know about the cleaner on a job: the
-- three ticks and their date. Never the note, never who checked. NULL when the caller has no
-- part in the job, nobody is assigned, or nothing was saved for that cleaner.
create function public.job_cleaner_badges(p_job_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id_checked', v.id_checked, 'background_checked', v.background_checked,
                            'insured', v.insured, 'checked_at', v.checked_at)
  from jobs j
  join crew_vetting v on v.crew_id = j.crew_id
  where j.id = p_job_id
    and (j.customer_id = auth.uid() or j.crew_id = auth.uid() or public.is_owner());
$$;

-- Unchanged from 20261127000002 except for the vetting gate.
create or replace function public.accept_job(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_crew() then raise exception 'Only crews can accept jobs'; end if;
  if private.vetting_required() and not private.crew_cleared(auth.uid()) then
    raise exception using errcode = 'CS008',
      message = 'Your ID and background checks need to be on file before you can take a clean. Please contact BrightClean.';
  end if;
  update jobs set status = 'accepted', crew_id = auth.uid(), accepted_at = now()
  where id = p_job_id and status = 'open';
  if not found then raise exception 'This job was already taken'; end if;
end $$;

-- Unchanged from 20261130000017 except for the vetting gate. Un-assigning is never refused.
create or replace function public.assign_job(p_job_id uuid, p_crew_id uuid) returns void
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
  if private.vetting_required() and not private.crew_cleared(p_crew_id) then
    raise exception using errcode = 'CS008',
      message = 'This cleaner''s ID and background checks are not both on file yet';
  end if;
  update jobs set crew_id = p_crew_id, status = 'accepted', accepted_at = now()
  where id = v_job.id and (crew_id is distinct from p_crew_id or status <> 'accepted');
end $$;

-- Same shape as 20261129000015 plus: require_vetting, members[].vetting, invites[].emailed_at.
create or replace function public.list_crew() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return jsonb_build_object(
    'require_vetting', private.vetting_required(),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'full_name', p.full_name, 'email', u.email, 'phone', p.phone,
               'crew_active', p.crew_active, 'online', p.online,
               'jobs_completed', (select count(*) from jobs j where j.crew_id = p.id and j.status = 'completed'),
               'vetting', private.vetting_json(p.id))
             order by p.full_name, p.id)
      from profiles p left join auth.users u on u.id = p.id
      where p.role = 'crew'), '[]'::jsonb),
    'invites', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'email', i.email, 'full_name', i.full_name,
               'created_at', i.created_at, 'expires_at', i.expires_at, 'emailed_at', i.emailed_at)
             order by i.created_at desc, i.id)
      from crew_invites i
      where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------
-- 6. Card removal (service role only)
-- ---------------------------------------------------------------------------
-- Forgets the card on file unless money still depends on it. Returns the Stripe customer id so
-- the route can detach the payment method there. Safe to repeat.
create function public.pay_clear_card(p_user uuid) returns jsonb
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
  if exists (select 1 from jobs where customer_id = p_user and payments_mode = 'stripe'
               and (balance_status in ('due', 'failed', 'checking') or deposit_status in ('due', 'failed', 'checking'))) then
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
-- 7. Invite emails (service role only)
-- ---------------------------------------------------------------------------
-- What the route needs to email one open invite, and the limit on how many it may send:
-- 20 invites emailed per owner per hour, 5 emails per invite. Checked here so that it holds
-- across server instances.
create function public.invite_for_email(p_owner uuid, p_invite_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare inv crew_invites%rowtype; v_owner_name text;
begin
  select full_name into v_owner_name from profiles where id = p_owner and role = 'owner';
  if not found then raise exception 'Owners only'; end if;
  select * into inv from crew_invites where id = p_invite_id;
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
  return jsonb_build_object('invite_id', inv.id, 'email', inv.email, 'full_name', inv.full_name,
    'token', inv.token, 'expires_at', inv.expires_at, 'emailed_at', inv.emailed_at,
    'invited_by_name', v_owner_name);
end $$;

create function public.invite_mark_emailed(p_invite_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update crew_invites set emailed_at = now(), email_count = email_count + 1
  where id = p_invite_id and accepted_at is null and revoked_at is null;
  if not found then raise exception 'Invite not found'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 8. Demo reset and go-live
-- ---------------------------------------------------------------------------
-- Both keep their bodies (20261201000019) under a *_payments name. The shared demo owner can
-- try the vetting switch; a reset puts it back so the next visitor's cleaner can claim a job.
alter function public.reset_demo() rename to reset_demo_payments;
revoke execute on function public.reset_demo_payments() from public, anon, authenticated;

create function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.reset_demo_payments(); -- refuses unless demo account + not live
  delete from crew_vetting where true;
  update app_settings set require_crew_vetting = false where id = 1 and require_crew_vetting;
end $$;

alter function public.go_live(text) rename to go_live_payments;
revoke execute on function public.go_live_payments(text) from public, anon, authenticated;

-- A live database starts with nobody vetted, the gate off and the default horizon, whatever
-- was tried while it was a demo. Running go_live() again on a live database changes nothing.
create function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare v_was_live boolean;
begin
  perform pg_advisory_xact_lock(784121); -- the lock go_live_base() takes
  select live into v_was_live from app_settings where id = 1;
  perform public.go_live_payments(p_owner_email);
  if v_was_live is not true then
    delete from crew_vetting where true;
    update app_settings set require_crew_vetting = false where id = 1 and require_crew_vetting;
    update rate_card set max_days_ahead = 90 where id = 1 and max_days_ahead <> 90;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 9. Function privileges
-- ---------------------------------------------------------------------------
-- Schema private has no default-privilege lock and no event trigger: close it explicitly.
revoke all on all functions in schema private from public, anon, authenticated;

-- The app (signed-in users). create or replace kept the grants of accept_job, assign_job,
-- reschedule_job, list_crew and quote_job; update_rate_card stays closed (save_rate_card
-- calls it as its definer).
grant execute on function public.owner_set_crew_vetting(uuid, boolean, boolean, boolean, text) to authenticated;
grant execute on function public.owner_set_require_vetting(boolean) to authenticated;
grant execute on function public.job_cleaner_badges(uuid) to authenticated;
grant execute on function public.reset_demo() to authenticated; -- refuses unless demo account + not live

-- The server routes (service role only; never anon or authenticated):
revoke execute on function
  public.pay_clear_card(uuid),
  public.invite_for_email(uuid, uuid),
  public.invite_mark_emailed(uuid)
  from public, anon, authenticated;
grant execute on function
  public.pay_clear_card(uuid),
  public.invite_for_email(uuid, uuid),
  public.invite_mark_emailed(uuid)
  to service_role;
-- No API role: confirm_clean_checked, confirm_clean_window, reset_demo_payments,
-- go_live_payments, go_live (service role / SQL editor as before), arrival_window_ok,
-- validate_rate_card, update_rate_card, everything in `private`.
