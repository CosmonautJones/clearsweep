-- 0.8.0: tips for cleaners, post-clean ratings, text-message reminders and "on my way" texts,
-- and an enforced late-cancellation fee.
--
-- Nothing here is retroactive:
--   * a job only carries a late-cancellation fee if it was booked after this migration (the fee
--     is copied onto the job when it is created, like the rest of its terms), and a plan visit
--     only if its customer has booked under the new terms;
--   * the fee is only charged to a card whose consent was given after this migration (the
--     consent text now names the fee); otherwise it is recorded as "not collected" for the owner;
--   * nobody gets a text until they turn texts on with their number and a consent tick, and no
--     text is sent until the Twilio keys are set on the server.
--
-- Every money path reuses the payment-task machinery of 20261201000019: a tip or a fee is an
-- off-session charge of the card on file (Stripe mode) or a recorded row (simulated mode).

-- ---------------------------------------------------------------------------
-- 0. Kinds and channels
-- ---------------------------------------------------------------------------
alter table public.payments drop constraint payments_kind_check;
alter table public.payments add constraint payments_kind_check
  check (kind in ('authorization', 'deposit', 'adjustment', 'balance', 'capture', 'refund', 'forfeit', 'tip', 'cancel_fee'));

alter table public.payment_tasks drop constraint payment_tasks_kind_check;
alter table public.payment_tasks add constraint payment_tasks_kind_check
  check (kind in ('balance', 'refund', 'deposit_visit', 'tip', 'cancel_fee'));

alter table public.notifications drop constraint notifications_channels_check;
alter table public.notifications add constraint notifications_channels_check
  check (channels <@ array['inapp', 'push', 'email', 'sms']);

-- When the new terms took effect. A card consent given before this does not cover the fee.
create table private.terms (
  id integer primary key default 1 check (id = 1),
  fee_terms_since timestamptz not null default now()
);
insert into private.terms (id) values (1);
revoke all on private.terms from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. Settings (rate card)
-- ---------------------------------------------------------------------------
-- late_cancel_fee: the least a late cancellation or a customer no-show costs. The deposit that
--   is kept counts towards it; only the shortfall is charged. 0 turns the fee off.
-- review_link:     optional public review page (Google, Yelp...). Shown to everyone who rates a
--   clean, whatever the rating: asking only happy customers ("review gating") is against
--   Google's rules.
alter table public.rate_card
  add column late_cancel_fee numeric(10,2) not null default 40 check (late_cancel_fee between 0 and 500),
  add column review_link text check (review_link is null or (char_length(review_link) <= 300 and review_link ~ '^https://[^\s]+$'));

-- Unchanged from 20261203000020 except for late_cancel_fee and review_link.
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
      ('auto_approve_hours', 1, 720), ('max_service_miles', 1, 500), ('max_days_ahead', 14, 365),
      ('late_cancel_fee', 0, 500)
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
  if p ? 'review_link' and jsonb_typeof(p -> 'review_link') not in ('null', 'string') then
    raise exception 'Rate card: review_link must be a web address';
  end if;
  if jsonb_typeof(p -> 'review_link') = 'string' and btrim(p ->> 'review_link') <> ''
     and (char_length(btrim(p ->> 'review_link')) > 300 or btrim(p ->> 'review_link') !~ '^https://[^\s]+$') then
    raise exception 'Rate card: the review link must start with https:// and be under 300 characters';
  end if;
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

-- Unchanged from 20261203000020 except for late_cancel_fee and review_link. An empty review
-- link clears it; a missing key leaves it.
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
    late_cancel_fee = coalesce((p ->> 'late_cancel_fee')::numeric, late_cancel_fee),
    review_link = case when not p ? 'review_link' then review_link
                       else nullif(btrim(coalesce(p ->> 'review_link', '')), '') end,
    updated_at = now(), updated_by = auth.uid()
  where id = 1;
end $$;

-- The wizard shows the fee next to the free-cancellation window. Added here and not in
-- compute_quote() so the quote stored on a job keeps the keys it has always had.
create or replace function public.quote_job(
  p_booking_type text, p_tier text, p_sqft integer, p_bedrooms integer, p_bathrooms numeric,
  p_flooring text[], p_condition text, p_lat double precision, p_lng double precision,
  p_scheduled_window timestamptz default null, p_plan text default null
) returns jsonb
language sql stable security definer set search_path = public as $$
  select public.compute_quote(p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
           p_lat, p_lng, p_scheduled_window,
           coalesce(p_plan, (select subscription_plan from profiles where id = auth.uid())))
         || jsonb_build_object('max_days_ahead', private.max_days_ahead(),
                               'late_cancel_fee', (select late_cancel_fee from rate_card where id = 1));
$$;

-- ---------------------------------------------------------------------------
-- 2. Job columns
-- ---------------------------------------------------------------------------
alter table public.jobs
  add column late_cancel_fee numeric(10,2) check (late_cancel_fee >= 0),
  add column tip_amount numeric(10,2) not null default 0 check (tip_amount >= 0),
  add column on_the_way_at timestamptz,
  add column eta_at timestamptz;

-- The fee is part of the terms a job is booked under. A plan visit made by the scheduler gets it
-- only once its customer has booked something under these terms (and so has seen them).
create function public.jobs_set_cancel_terms() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.late_cancel_fee is null
     and (not coalesce(new.auto_generated, false)
          or exists (select 1 from jobs where customer_id = new.customer_id and not auto_generated and late_cancel_fee is not null)) then
    new.late_cancel_fee := (select late_cancel_fee from rate_card where id = 1);
  end if;
  return new;
end $$;
create trigger jobs_set_cancel_terms before insert on public.jobs
  for each row execute function public.jobs_set_cancel_terms();
revoke all on function public.jobs_set_cancel_terms() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Tips: 100% to the cleaner, after the clean, once per clean
-- ---------------------------------------------------------------------------
create function public.tip_job(p_job_id uuid, p_amount numeric) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; v_amount numeric := round(coalesce(p_amount, 0), 2); v_max numeric;
  v_task uuid; v_payment uuid; v_label text; v_crew text; v_me profiles%rowtype;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null or j.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if j.status <> 'completed' then raise exception 'You can tip once the clean is approved'; end if;
  if j.crew_id is null then raise exception 'There is no cleaner to tip on this clean'; end if;
  if coalesce(j.completed_at, j.approved_at, j.updated_at) < now() - interval '14 days' then
    raise exception 'Tips can be added for 14 days after a clean';
  end if;
  v_max := least(500, greatest(100, j.estimated_price));
  if v_amount < 1 or v_amount > v_max then
    raise exception 'A tip must be between $1 and %', private.money(v_max);
  end if;
  if exists (select 1 from payments where job_id = j.id and kind = 'tip' and status in ('pending', 'succeeded')) then
    raise exception 'You already tipped for this clean. Thank you!';
  end if;
  v_label := public.notify_job_label(j.booking_type, j.service_tier);
  v_crew := coalesce((select nullif(split_part(btrim(full_name), ' ', 1), '') from profiles where id = j.crew_id), 'your cleaner');

  if j.payments_mode is distinct from 'stripe' then
    insert into payments (job_id, customer_id, amount, kind, method_label) values (j.id, j.customer_id, v_amount, 'tip', 'Simulated card');
    update jobs set tip_amount = tip_amount + v_amount where id = j.id;
    perform public.notify(j.crew_id, 'tip_received', format('You got a %s tip', private.money(v_amount)),
      format('Your customer tipped %s for the %s. It''s added to your earnings.', private.money(v_amount), v_label), j.id);
    return jsonb_build_object('status', 'paid', 'amount', v_amount, 'crew_name', v_crew);
  end if;

  select * into v_me from profiles where id = j.customer_id;
  if v_me.card_consent_at is null or not exists (select 1 from private.stripe_customers where user_id = j.customer_id) then
    raise exception 'Add a card under your account to leave a tip';
  end if;
  if private.chargeable_cents(v_amount) = 0 then raise exception 'A tip must be at least $1'; end if;
  v_task := private.queue_task(j.id, null, j.customer_id, 'tip', v_amount, null);
  if v_task is null then raise exception 'Your tip is already on its way. Thank you!'; end if;
  insert into payments (job_id, customer_id, amount, kind, status, method_label)
  values (j.id, j.customer_id, v_amount, 'tip', 'pending', private.card_label(j.customer_id))
  returning id into v_payment;
  update payment_tasks set payment_id = v_payment where id = v_task;
  return jsonb_build_object('status', 'pending', 'amount', v_amount, 'crew_name', v_crew);
end $$;

-- ---------------------------------------------------------------------------
-- 4. Ratings
-- ---------------------------------------------------------------------------
-- One rating per clean, by its customer. The customer and the owner read it; the cleaner gets
-- the stars (crew_rating_summary), never the comment.
create table public.job_reviews (
  job_id uuid primary key references public.jobs (id) on delete cascade,
  customer_id uuid not null references public.profiles (id) on delete cascade,
  crew_id uuid references public.profiles (id) on delete set null,
  rating smallint not null check (rating between 1 and 5),
  comment text check (comment is null or char_length(comment) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index job_reviews_crew_idx on public.job_reviews (crew_id, created_at desc);
create index job_reviews_customer_idx on public.job_reviews (customer_id);
alter table public.job_reviews enable row level security;
revoke all on public.job_reviews from anon, authenticated;
grant select on public.job_reviews to authenticated;
create policy job_reviews_read on public.job_reviews for select to authenticated
  using (customer_id = auth.uid() or public.is_owner());

-- Rates (or, within 14 days, re-rates) a finished clean. Ratings stay open for 30 days.
-- Returns the owner's public review link, if one is set, for every rating.
create function public.rate_job(p_job_id uuid, p_rating integer, p_comment text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; old job_reviews%rowtype; v_comment text := nullif(btrim(coalesce(p_comment, '')), '');
  v_label text; r record; v_stars text;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null or j.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if j.status <> 'completed' then raise exception 'You can rate a clean once it is approved'; end if;
  if p_rating is null or p_rating not between 1 and 5 then raise exception 'Choose 1 to 5 stars'; end if;
  if char_length(coalesce(v_comment, '')) > 1000 then raise exception 'Keep the comment under 1000 characters'; end if;
  select * into old from job_reviews where job_id = j.id;
  if old.job_id is null and coalesce(j.completed_at, j.approved_at, j.updated_at) < now() - interval '30 days' then
    raise exception 'Ratings are open for 30 days after a clean';
  end if;
  if old.job_id is not null and old.created_at < now() - interval '14 days' then
    raise exception 'This rating can no longer be changed';
  end if;
  insert into job_reviews (job_id, customer_id, crew_id, rating, comment)
  values (j.id, j.customer_id, j.crew_id, p_rating, v_comment)
  on conflict (job_id) do update set rating = excluded.rating, comment = excluded.comment, updated_at = now();

  v_label := public.notify_job_label(j.booking_type, j.service_tier);
  v_stars := p_rating || ' star' || case when p_rating = 1 then '' else 's' end;
  if old.job_id is null or old.rating <> p_rating then
    perform public.notify(j.crew_id, 'rating_received', format('You got %s', v_stars),
      format('Your customer rated the %s %s.', v_label, v_stars), j.id);
    if p_rating <= 3 then
      for r in select id from profiles where role = 'owner' order by id loop
        perform public.notify(r.id, 'low_rating', format('A clean was rated %s', v_stars),
          left(format('The %s was rated %s%s', v_label, v_stars,
                      case when v_comment is not null then ': "' || v_comment || '"' else '.' end), 240), j.id);
      end loop;
    end if;
  end if;
  return jsonb_build_object('rating', p_rating, 'review_link', (select review_link from rate_card where id = 1));
end $$;

-- A cleaner's own stars (or, for the owner, any cleaner's): average and count over the last
-- 90 days, and the latest few ratings without comments.
create function public.crew_rating_summary(p_crew_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_crew uuid := coalesce(p_crew_id, auth.uid());
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if v_crew is distinct from auth.uid() and not public.is_owner() then raise exception 'Owners only'; end if;
  return (
    select jsonb_build_object(
      'average', round(avg(rating) filter (where created_at > now() - interval '90 days'), 2),
      'count', count(*) filter (where created_at > now() - interval '90 days'),
      'all_time_count', count(*),
      'recent', coalesce((select jsonb_agg(jsonb_build_object('job_id', x.job_id, 'rating', x.rating, 'created_at', x.created_at)
                                           order by x.created_at desc)
                          from (select job_id, rating, created_at from job_reviews where crew_id = v_crew
                                order by created_at desc limit 5) x), '[]'::jsonb))
    from job_reviews where crew_id = v_crew);
end $$;

-- ---------------------------------------------------------------------------
-- 5. Text messages
-- ---------------------------------------------------------------------------
-- US numbers only for now (E.164, +1). Texts go only to a number its owner turned on with the
-- consent tick; a STOP reply (seen by the provider as error 21610) sets sms_opted_out_at.
alter table public.profiles
  add column sms_phone text check (sms_phone is null or sms_phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'),
  add column sms_consent_at timestamptz,
  add column sms_opted_out_at timestamptz;

create function public.set_sms_alerts(p_phone text, p_on boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'); v_phone text;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if p_on is not true then
    update profiles set sms_consent_at = null where id = auth.uid();
    return jsonb_build_object('on', false);
  end if;
  if char_length(v_digits) = 10 then v_digits := '1' || v_digits; end if;
  v_phone := '+' || v_digits;
  if v_phone !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' then
    raise exception 'Enter a 10-digit US mobile number';
  end if;
  update profiles set sms_phone = v_phone, sms_consent_at = now(), sms_opted_out_at = null where id = auth.uid();
  return jsonb_build_object('on', true, 'phone', v_phone);
end $$;

-- The two kinds that are worth a text. Every other notification stays push / email / in-app.
create function public.notifications_add_sms() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.kind in ('visit_reminder', 'on_the_way') and not ('sms' = any (new.channels)) then
    new.channels := new.channels || array['sms'];
  end if;
  return new;
end $$;
create trigger notifications_add_sms before insert on public.notifications
  for each row execute function public.notifications_add_sms();
revoke all on function public.notifications_add_sms() from public, anon, authenticated;

-- "I'm on my way", from the assigned cleaner, from 3 hours before the arrival window until
-- 3 hours after its start. Sending it again updates the time (the customer's notification is
-- updated in place for 10 minutes, see notify()).
create function public.crew_on_the_way(p_job_id uuid, p_eta_minutes integer default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; v_name text; v_eta timestamptz;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null or j.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if j.status <> 'accepted' then raise exception 'You can only send this before the clean starts'; end if;
  if j.scheduled_window > now() + interval '3 hours' then
    raise exception 'You can send this from 3 hours before the arrival window';
  end if;
  if j.scheduled_window < now() - interval '3 hours' then raise exception 'This arrival window has passed'; end if;
  if p_eta_minutes is not null and p_eta_minutes not between 1 and 180 then
    raise exception 'Arrival time must be between 1 and 180 minutes';
  end if;
  v_eta := case when p_eta_minutes is not null then now() + make_interval(mins => p_eta_minutes) end;
  update jobs set on_the_way_at = now(), eta_at = v_eta where id = j.id;
  v_name := coalesce((select nullif(split_part(btrim(full_name), ' ', 1), '') from profiles where id = j.crew_id), 'Your cleaner');
  perform public.notify(j.customer_id, 'on_the_way', 'Your cleaner is on the way',
    format('%s is heading to you now%s.', v_name,
           case when p_eta_minutes is not null then format(' and should arrive in about %s minutes', p_eta_minutes) else '' end),
    j.id);
  return jsonb_build_object('on_the_way_at', now(), 'eta_at', v_eta);
end $$;

-- ---------------------------------------------------------------------------
-- 6. Late-cancellation fee
-- ---------------------------------------------------------------------------
-- The money side of a late cancellation or customer no-show, after cancel_deposit(). The caller
-- holds the row lock on the job. Charges only the part of the job's fee that the kept deposit
-- does not already cover, never more than the clean's price. Returns what is being charged.
create function private.charge_cancel_fee(p_job_id uuid) returns numeric
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; v_fee numeric; v_kept numeric; v_due numeric; v_task uuid; v_payment uuid; v_me profiles%rowtype;
begin
  select * into j from jobs where id = p_job_id;
  v_fee := least(coalesce(j.late_cancel_fee, 0), j.estimated_price);
  if v_fee <= 0 then return 0; end if;
  select coalesce(sum(amount), 0) into v_kept from payments
  where job_id = j.id and kind = 'forfeit' and status in ('pending', 'succeeded');
  v_due := round(v_fee - v_kept, 2);
  if private.chargeable_cents(v_due) = 0 then return 0; end if;
  if exists (select 1 from payments where job_id = j.id and kind = 'cancel_fee') then return 0; end if;

  if j.payments_mode is distinct from 'stripe' then
    insert into payments (job_id, customer_id, amount, kind, method_label) values (j.id, j.customer_id, v_due, 'cancel_fee', 'Simulated card');
    return v_due;
  end if;
  select * into v_me from profiles where id = j.customer_id;
  if v_me.card_consent_at is null or v_me.card_consent_at < (select fee_terms_since from private.terms where id = 1)
     or not exists (select 1 from private.stripe_customers where user_id = j.customer_id) then
    -- No card agreed for this: recorded for the owner (owner_overview().cancel_fees), never charged.
    insert into payments (job_id, customer_id, amount, kind, status, method_label)
    values (j.id, j.customer_id, v_due, 'cancel_fee', 'cancelled', 'Not collected');
    return 0;
  end if;
  v_task := private.queue_task(j.id, null, j.customer_id, 'cancel_fee', v_due, null);
  if v_task is null then return 0; end if;
  insert into payments (job_id, customer_id, amount, kind, status, method_label)
  values (j.id, j.customer_id, v_due, 'cancel_fee', 'pending', private.card_label(j.customer_id))
  returning id into v_payment;
  update payment_tasks set payment_id = v_payment where id = v_task;
  return v_due;
end $$;

-- Unchanged from 20261201000019 except for the late fee.
create or replace function public.cancel_job(p_job_id uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; free_hours numeric; hrs numeric; refunded boolean; v_fee numeric := 0;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.customer_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.status not in ('open', 'accepted') then raise exception 'This clean can no longer be cancelled'; end if;
  free_hours := coalesce((v_job.quote ->> 'cancel_free_hours')::numeric, 48);
  hrs := extract(epoch from (v_job.scheduled_window - now())) / 3600;
  refunded := hrs >= free_hours;
  perform private.cancel_deposit(v_job.id, refunded);
  if not refunded then v_fee := private.charge_cancel_fee(v_job.id); end if;
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason where id = v_job.id;
  return jsonb_build_object('refunded', refunded, 'deposit', v_job.deposit_amount, 'hours_before', round(hrs, 1),
    'cancel_free_hours', free_hours, 'late_fee', v_fee);
end $$;

-- Unchanged from 20261128000012 except that a clean with a late fee and no deposit is checked too.
create or replace function public.confirm_cancellation(p_job_id uuid, p_reason text, p_expect_refund boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare result jsonb; v_fee numeric;
begin
  select coalesce(late_cancel_fee, 0) into v_fee from jobs where id = p_job_id;
  result := public.cancel_job(p_job_id, p_reason);
  if ((result ->> 'deposit')::numeric > 0 or coalesce(v_fee, 0) > 0)
     and (result ->> 'refunded')::boolean is distinct from p_expect_refund then
    raise exception using errcode = 'CS002', detail = result->>'refunded', message = 'The cancellation deadline changed the refund. Review the amount and confirm again.';
  end if;
  return result;
end $$;

-- Unchanged from 20261130000017 except that a customer no-show costs the late fee.
create or replace function public.report_no_show(p_job_id uuid, p_who text) returns void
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
    perform private.charge_cancel_fee(v_job.id);
  end if;
end $$;

-- The owner lets a late fee go: anything not yet with Stripe is cancelled.
create function public.owner_waive_cancel_fee(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; n integer;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if exists (select 1 from payment_tasks where job_id = j.id and kind = 'cancel_fee'
                                           and (status = 'processing' or (status = 'failed' and outcome_unknown))) then
    raise exception 'This fee may be going through right now. Check it in Stripe first.';
  end if;
  update payments set status = 'cancelled', method_label = 'Waived', failure_message = null, updated_at = now()
  where job_id = j.id and kind = 'cancel_fee' and status in ('pending', 'failed', 'cancelled');
  get diagnostics n = row_count;
  update payment_tasks set status = 'cancelled', updated_at = now()
  where job_id = j.id and kind = 'cancel_fee' and status in ('queued', 'failed');
  if n = 0 then raise exception 'No fee to waive on this clean'; end if;
end $$;

-- The owner tries a failed late fee again (the customer may have updated their card).
create function public.owner_retry_cancel_fee(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; t payment_tasks%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  select * into t from payment_tasks where job_id = j.id and kind = 'cancel_fee' and status = 'failed'
  order by created_at desc, id limit 1 for update;
  if t.id is null then raise exception 'No failed fee to retry on this clean'; end if;
  if t.outcome_unknown then
    raise exception 'The last charge may have gone through. It has to be checked in Stripe before it can be retried.';
  end if;
  update payment_tasks set status = 'queued', schedule_step = 0, next_attempt_at = now(), updated_at = now() where id = t.id;
  update payments set status = 'pending', failure_message = null, updated_at = now() where id = t.payment_id and status = 'failed';
  perform private.kick_payments_once();
end $$;

-- ---------------------------------------------------------------------------
-- 7. Payment results for tips and fees
-- ---------------------------------------------------------------------------
-- The 20261201000019 function keeps its body under a new name and handles every other kind.
-- A tip and a fee differ from it in two ways: a fee is charged on a *cancelled* clean (it must
-- not be refunded for that), and neither changes balance_status / deposit_status.
alter function private.apply_task_result(uuid, boolean, text, text, boolean) rename to apply_task_result_v07;

create function private.apply_task_result(
  p_task_id uuid, p_ok boolean, p_ref text, p_error text, p_retryable boolean
) returns void
language plpgsql security definer set search_path = public as $$
declare
  t payment_tasks%rowtype; j jobs%rowtype; v_kind text; v_job_id uuid; v_label text; v_final boolean; v_step integer;
  v_error text := left(coalesce(nullif(btrim(p_error), ''), 'The payment did not go through'), 300);
  v_refund uuid; v_payment uuid; r record;
begin
  select kind, job_id into v_kind, v_job_id from payment_tasks where id = p_task_id;
  if not found or v_kind not in ('tip', 'cancel_fee') then
    perform private.apply_task_result_v07(p_task_id, p_ok, p_ref, p_error, p_retryable);
    return;
  end if;
  if p_ok is null then raise exception 'Missing payment result'; end if;
  if v_job_id is not null then
    select * into j from jobs where id = v_job_id for update; -- job before task, as everywhere
  end if;
  select * into t from payment_tasks where id = p_task_id for update;
  -- Already paid (a second charge is refunded), or its job is gone (the money goes back):
  -- exactly as for any other charge.
  if t.status = 'done' or t.job_id is null then
    perform private.apply_task_result_v07(p_task_id, p_ok, p_ref, p_error, p_retryable);
    return;
  end if;
  v_label := public.notify_job_label(j.booking_type, j.service_tier);

  if p_ok then
    if coalesce(p_ref, '') = '' then raise exception 'Missing payment reference'; end if;
    update payments set status = 'succeeded', stripe_payment_intent_id = p_ref, failure_message = null,
      attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id;
    update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false, updated_at = now()
    where id = t.id;
    if t.status = 'cancelled' then
      -- Waived while the charge was with Stripe: give it straight back.
      v_refund := private.queue_task(j.id, null, t.customer_id, 'refund', t.amount, p_ref);
      if v_refund is null then
        v_refund := private.queue_task(null, null, t.customer_id, 'refund', t.amount, p_ref);
      end if;
      if v_refund is not null then
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (j.id, t.customer_id, -t.amount, 'refund', 'pending', private.card_label(t.customer_id))
        returning id into v_payment;
        update payment_tasks set payment_id = v_payment where id = v_refund;
      end if;
      return;
    end if;
    if t.kind = 'tip' then
      update jobs set tip_amount = tip_amount + t.amount where id = j.id;
      perform public.notify(j.crew_id, 'tip_received', format('You got a %s tip', private.money(t.amount)),
        format('Your customer tipped %s for the %s. It''s added to your earnings.', private.money(t.amount), v_label), j.id);
      perform public.notify(t.customer_id, 'payment_succeeded', 'Thanks for the tip',
        format('We charged %s to your card. All of it goes to your cleaner.', private.money(t.amount)), j.id);
    else
      perform public.notify(t.customer_id, 'payment_succeeded', 'Late-cancellation fee charged',
        format('We charged %s to your card for the late cancellation of your %s.', private.money(t.amount), v_label), j.id);
    end if;
    return;
  end if;

  if t.status <> 'processing' then return; end if;
  v_step := t.schedule_step + 1;
  v_final := coalesce(p_retryable, false) is not true or v_step >= 3;
  update payment_tasks set
    status = case when v_final then 'failed' else 'queued' end,
    attempts = attempts + 1, schedule_step = v_step, last_error = v_error,
    next_attempt_at = case when v_final then next_attempt_at
                           when v_step = 1 then now() + interval '1 day'
                           else now() + interval '2 days' end,
    updated_at = now()
  where id = t.id;
  update payments set status = 'failed', failure_message = v_error, attempts = t.attempts + 1, updated_at = now()
  where id = t.payment_id and status <> 'succeeded';
  if t.kind = 'tip' then
    -- Only the customer hears about a tip that did not go through; they can try again.
    if v_final then
      perform public.notify(t.customer_id, 'payment_failed', 'Your tip didn''t go through',
        format('We couldn''t charge the %s tip to your card. You can update your card and tip again from the clean.', private.money(t.amount)), j.id);
    end if;
    return;
  end if;
  perform public.notify(t.customer_id, 'payment_failed', 'Your late-cancellation fee didn''t go through',
    format('We couldn''t charge the %s late-cancellation fee. Update your card in the app%s', private.money(t.amount),
           case when v_final then '.' else ' and we''ll try again.' end), j.id);
  if v_final then
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'A late-cancellation fee failed',
        format('A %s late-cancellation fee for a %s failed for the last time. Retry it or waive it.', private.money(t.amount), v_label), j.id);
    end loop;
  end if;
end $$;
revoke all on function private.apply_task_result(uuid, boolean, text, text, boolean) from public, anon, authenticated;
revoke all on function private.apply_task_result_v07(uuid, boolean, text, text, boolean) from public, anon, authenticated;

-- Unchanged from 20261201000019 except that the owner's message names a tip or a fee.
create or replace function private.park_unknown_tasks() returns integer
language plpgsql security definer set search_path = public as $$
declare
  c record; t payment_tasks%rowtype; r record; n integer := 0;
  c_error constant text := 'Outcome unknown — check Stripe before retrying';
begin
  for c in select id, job_id from payment_tasks
           where status = 'processing' and coalesce(attempt_started_at, claimed_at) <= now() - interval '23 hours'
           order by id
  loop
    if c.job_id is not null then perform 1 from jobs where id = c.job_id for update; end if;
    select * into t from payment_tasks
    where id = c.id and status = 'processing' and coalesce(attempt_started_at, claimed_at) <= now() - interval '23 hours'
    for update;
    continue when t.id is null;
    update payment_tasks set status = 'failed', outcome_unknown = true, attempts = attempts + 1,
      last_error = c_error, updated_at = now()
    where id = t.id;
    update payments set status = 'failed', failure_message = 'We could not confirm this payment and are checking it.',
      attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id and status <> 'succeeded';
    if t.kind = 'balance' then
      update jobs set balance_status = 'checking' where id = t.job_id and status <> 'cancelled';
    elsif t.kind = 'deposit_visit' then
      update jobs set deposit_status = 'checking' where id = t.job_id and status <> 'cancelled';
    end if;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'Check a payment in Stripe',
        format('We never heard back about a %s %s. Look it up in Stripe before retrying or marking it paid.',
               private.money(t.amount), case t.kind when 'refund' then 'refund' when 'balance' then 'balance charge'
                                                    when 'tip' then 'tip charge' when 'cancel_fee' then 'late-cancellation fee'
                                                    else 'visit deposit charge' end),
        t.job_id);
    end loop;
    n := n + 1;
  end loop;
  return n;
end $$;

-- A job row is about to go: a tip or fee that has not reached Stripe goes with it (nobody to
-- charge, nothing taken). The rest is exactly 20261201000019.
alter function private.release_job_money(uuid) rename to release_job_money_v07;
create function private.release_job_money(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update payments set status = 'cancelled', updated_at = now()
  where id in (select payment_id from payment_tasks
               where job_id = p_job_id and kind in ('tip', 'cancel_fee') and status in ('queued', 'failed') and not outcome_unknown)
    and status in ('pending', 'failed');
  delete from payment_tasks
  where job_id = p_job_id and kind in ('tip', 'cancel_fee') and status in ('queued', 'failed') and not outcome_unknown;
  perform private.release_job_money_v07(p_job_id);
end $$;
revoke all on function private.release_job_money(uuid) from public, anon, authenticated;
revoke all on function private.release_job_money_v07(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 8. Owner overview: fees, tips and ratings
-- ---------------------------------------------------------------------------
-- Every key of the 20261201000019 overview is unchanged. Added:
--   cancel_fees: late fees of the last 60 days that are not simply paid (due, failed, checking,
--                not collected), for the owner to retry or waive;
--   tips_30d:    tips received in the last 30 days;
--   ratings:     average and count over 90 days, and the low ratings (3 stars or fewer) of the
--                last 30 days with their comments.
alter function public.owner_overview() rename to owner_overview_v07;
revoke execute on function public.owner_overview_v07() from public, anon, authenticated;

create function public.owner_overview() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return public.owner_overview_v07() || jsonb_build_object(
    'cancel_fees', (select coalesce(jsonb_agg(jsonb_build_object(
                      'job_id', p.job_id, 'customer_id', p.customer_id, 'amount', p.amount,
                      'status', case when t.outcome_unknown then 'checking'
                                     when p.method_label = 'Not collected' and p.status = 'cancelled' then 'not_collected'
                                     when p.status = 'pending' then 'due' else p.status end,
                      'last_error', coalesce(t.last_error, p.failure_message),
                      'cancelled_at', j.cancelled_at, 'cancel_reason', j.cancel_reason)
                      order by p.created_at desc, p.id), '[]'::jsonb)
                    from payments p join jobs j on j.id = p.job_id
                    left join payment_tasks t on t.payment_id = p.id
                    where p.kind = 'cancel_fee' and p.created_at > now() - interval '60 days'
                      and (p.status in ('pending', 'failed') or (p.status = 'cancelled' and p.method_label = 'Not collected'))),
    'tips_30d', (select coalesce(sum(p.amount), 0) from payments p
                 where p.kind = 'tip' and p.status = 'succeeded' and p.created_at > now() - interval '30 days'),
    'ratings', jsonb_build_object(
      'average', (select round(avg(rating), 2) from job_reviews where created_at > now() - interval '90 days'),
      'count', (select count(*) from job_reviews where created_at > now() - interval '90 days'),
      'low', (select coalesce(jsonb_agg(jsonb_build_object(
                'job_id', r.job_id, 'customer_id', r.customer_id, 'crew_id', r.crew_id, 'rating', r.rating,
                'comment', r.comment, 'created_at', r.created_at) order by r.created_at desc), '[]'::jsonb)
              from job_reviews r where r.rating <= 3 and r.created_at > now() - interval '30 days'))
  );
end $$;

-- ---------------------------------------------------------------------------
-- 9. Grants
-- ---------------------------------------------------------------------------
revoke all on function public.tip_job(uuid, numeric) from public, anon;
revoke all on function public.rate_job(uuid, integer, text) from public, anon;
revoke all on function public.crew_rating_summary(uuid) from public, anon;
revoke all on function public.set_sms_alerts(text, boolean) from public, anon;
revoke all on function public.crew_on_the_way(uuid, integer) from public, anon;
revoke all on function public.owner_waive_cancel_fee(uuid) from public, anon;
revoke all on function public.owner_retry_cancel_fee(uuid) from public, anon;
revoke all on function public.owner_overview() from public, anon;
revoke all on function public.cancel_job(uuid, text) from public, anon, authenticated;
revoke all on function public.confirm_cancellation(uuid, text, boolean) from public, anon;
revoke all on function public.report_no_show(uuid, text) from public, anon;
revoke all on function public.quote_job(text, text, integer, integer, numeric, text[], text, double precision, double precision, timestamptz, text) from public, anon;
revoke all on function public.update_rate_card(jsonb) from public, anon, authenticated;
revoke all on function public.validate_rate_card(jsonb) from public, anon, authenticated;
revoke all on function private.charge_cancel_fee(uuid) from public, anon, authenticated;
revoke all on function private.park_unknown_tasks() from public, anon, authenticated;
grant execute on function public.tip_job(uuid, numeric) to authenticated;
grant execute on function public.rate_job(uuid, integer, text) to authenticated;
grant execute on function public.crew_rating_summary(uuid) to authenticated;
grant execute on function public.set_sms_alerts(text, boolean) to authenticated;
grant execute on function public.crew_on_the_way(uuid, integer) to authenticated;
grant execute on function public.owner_waive_cancel_fee(uuid) to authenticated;
grant execute on function public.owner_retry_cancel_fee(uuid) to authenticated;
grant execute on function public.owner_overview() to authenticated;
grant execute on function public.confirm_cancellation(uuid, text, boolean) to authenticated;
grant execute on function public.report_no_show(uuid, text) to authenticated;
grant execute on function public.quote_job(text, text, integer, integer, numeric, text[], text, double precision, double precision, timestamptz, text) to authenticated;
