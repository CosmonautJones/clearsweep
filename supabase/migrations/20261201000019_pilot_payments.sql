-- ClearSweep v0.6.0 — real money: Stripe checkout sessions, payment tasks, refunds.
--
-- Contract: docs/superpowers/specs/2026-11-28-clearsweep-pilot-phase3.md and
-- docs/superpowers/specs/phase3-db-interface.md (the functions the server routes call).
-- Every UPDATE / DELETE below carries a WHERE (Supabase safeupdate is on for the API roles).
-- Functions start with no API privileges (20261129000015); section 13 grants them.
--
-- Rules this migration keeps:
--   * a database in `simulated` mode behaves exactly as before for every existing RPC;
--   * no Stripe secret, client secret or card number is ever stored here;
--   * a job is created in stripe mode only by pay_finalize_checkout(), after the server has
--     verified the payment with Stripe, and only when the amount paid equals the deposit;
--   * every charge and refund is a row in payment_tasks, at most one live row per job and kind;
--   * lock order everywhere: checkout session -> profile -> job -> payment task -> payment.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column payments_mode text not null default 'simulated'
    constraint app_settings_payments_mode_check check (payments_mode in ('simulated', 'stripe')),
  -- Real cards only in a database finalised with go_live().
  add constraint app_settings_stripe_needs_live check (payments_mode = 'simulated' or live);

-- Card on file (display only: brand and last four digits). Not client-writable: profile
-- updates are column-granted. The Stripe customer id is kept out of this table because the
-- app reads profiles with select *; it lives in private.stripe_customers.
alter table public.profiles
  add column card_brand text constraint profiles_card_brand_len check (char_length(card_brand) <= 20),
  add column card_last4 text constraint profiles_card_last4_check check (card_last4 ~ '^[0-9]{4}$'),
  add column card_consent_at timestamptz;
comment on column public.profiles.card_consent_at is 'When the customer authorised later charges (balance, plan-visit deposits)';

alter table public.payments
  add column status text not null default 'succeeded'
    constraint payments_status_check check (status in ('pending', 'succeeded', 'failed', 'refunded', 'cancelled')),
  add column stripe_payment_intent_id text constraint payments_stripe_payment_intent_key unique,
  add column stripe_refund_id text constraint payments_stripe_refund_key unique,
  add column failure_message text,
  add column attempts integer not null default 0,
  add column updated_at timestamptz not null default now();
comment on column public.payments.status is 'Only succeeded rows are money that moved; sums shown to users count only those';

-- The money path of a job is fixed when it is booked.
alter table public.jobs
  add column payments_mode text not null default 'simulated'
    constraint jobs_payments_mode_check check (payments_mode in ('simulated', 'stripe')),
  add column balance_status text
    constraint jobs_balance_status_check check (balance_status in ('due', 'paid', 'failed', 'checking')),
  add column deposit_status text
    constraint jobs_deposit_status_check check (deposit_status in ('due', 'paid', 'failed', 'checking'));
comment on column public.jobs.balance_status is 'due | paid | failed | checking (the last charge has an unknown outcome and a person is checking Stripe; nothing for the customer to do)';

-- ---------------------------------------------------------------------------
-- 2. Tables (no client access at all)
-- ---------------------------------------------------------------------------
create table public.checkout_sessions (
  id uuid primary key, -- the wizard's booking request id
  customer_id uuid not null references public.profiles (id) on delete cascade,
  payload jsonb not null, -- the confirm_clean arguments
  quote jsonb,
  total numeric(10, 2),
  deposit numeric(10, 2),
  stripe_payment_intent_id text unique, -- PaymentIntent, or SetupIntent when the deposit is 0
  superseded_intents text[] not null default '{}',
  status text not null default 'open' check (status in ('open', 'paid', 'booked', 'expired', 'failed')),
  fail_status text check (fail_status in ('quote_changed', 'amount_mismatch')),
  fail_reason text,
  refund_task_id uuid,
  consent_at timestamptz,
  -- Set by pay_mark_checkout_paid(): Stripe has the money, the booking is not made yet.
  paid_at timestamptz,
  paid_amount_cents integer,
  paid_brand text,
  paid_last4 text,
  alerted_at timestamptz,
  job_id uuid references public.jobs (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '2 hours'
);
create index checkout_sessions_customer_idx on public.checkout_sessions (customer_id);
create index checkout_sessions_job_idx on public.checkout_sessions (job_id);
create index checkout_sessions_open_idx on public.checkout_sessions (expires_at) where status = 'open';

create table public.payment_tasks (
  id uuid primary key default gen_random_uuid(),
  -- set null, not cascade: money still owed either way must outlive the job and the account.
  -- private.release_job_money() detaches or removes every task before a job row goes, so
  -- these foreign-key actions never have anything left to do.
  job_id uuid references public.jobs (id) on delete set null,
  checkout_session_id uuid references public.checkout_sessions (id) on delete set null,
  customer_id uuid references public.profiles (id) on delete set null,
  kind text not null check (kind in ('balance', 'refund', 'deposit_visit')),
  amount numeric(10, 2) not null check (amount > 0),
  status text not null default 'queued' check (status in ('queued', 'processing', 'done', 'failed', 'cancelled')),
  attempts integer not null default 0,      -- concluded attempts; the next one is attempts + 1
  schedule_step integer not null default 0, -- declines since the last (re)start of the retry schedule
  tries integer not null default 0,         -- times claimed, including re-claims of a stuck attempt
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  attempt_started_at timestamptz,           -- first claim of the current attempt
  outcome_unknown boolean not null default false, -- parked: Stripe must be checked by a person
  last_error text,
  payment_id uuid references public.payments (id) on delete set null,
  stripe_intent_id text, -- refund: the PaymentIntent to refund
  customer_retries timestamptz[] not null default '{}', -- when the customer asked for a retry
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint payment_tasks_refund_target check (kind <> 'refund' or stripe_intent_id is not null)
);
-- One live charge / refund per job and kind, whatever races.
create unique index payment_tasks_job_kind_idx on public.payment_tasks (job_id, kind)
  where status in ('queued', 'processing', 'done');
-- A payment that never became a booking is refunded at most once.
create unique index payment_tasks_orphan_refund_idx on public.payment_tasks (stripe_intent_id)
  where kind = 'refund' and job_id is null;
create index payment_tasks_due_idx on public.payment_tasks (next_attempt_at) where status in ('queued', 'processing');
create index payment_tasks_payment_idx on public.payment_tasks (payment_id);
create index payment_tasks_customer_idx on public.payment_tasks (customer_id);
create index payment_tasks_session_idx on public.payment_tasks (checkout_session_id);

create table public.stripe_events (
  id text primary key,
  type text,
  received_at timestamptz not null default now()
);

alter table public.checkout_sessions enable row level security;
alter table public.payment_tasks enable row level security;
alter table public.stripe_events enable row level security;
-- The owner's free-text note on a payment (paid offline). Owner-only: the customer and the
-- cleaner read payments rows, never this.
create table public.payment_owner_notes (
  payment_id uuid primary key references public.payments (id) on delete cascade,
  note text not null check (char_length(note) between 1 and 500),
  created_at timestamptz not null default now()
);
alter table public.payment_owner_notes enable row level security;
revoke all on public.payment_owner_notes from anon, authenticated, public;
grant select on public.payment_owner_notes to authenticated;
create policy payment_owner_notes_owner_read on public.payment_owner_notes for select to authenticated
  using ((select public.is_owner()));

-- A cleaner sees the payment rows of their jobs exactly as before for simulated jobs. Rows of
-- card-paid jobs carry Stripe ids and decline messages: those are for the customer and the
-- owner only.
create function public.crew_can_view_payments(p_job_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from jobs j
                 where j.id = p_job_id and j.crew_id = auth.uid() and j.payments_mode = 'simulated');
$$;
drop policy payments_read on public.payments;
create policy payments_read on public.payments for select to authenticated
  using (customer_id = (select auth.uid()) or (select public.is_owner()) or public.crew_can_view_payments(job_id));

-- RLS on, no policy, no grant: nothing is readable or writable by anon / authenticated.
revoke all on public.checkout_sessions, public.payment_tasks, public.stripe_events from anon, authenticated, public;

create table private.stripe_customers (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  customer_id text not null unique,
  created_at timestamptz not null default now()
);
create table private.payments_config (
  id integer primary key check (id = 1),
  run_url text,
  secret text
);
revoke all on private.stripe_customers, private.payments_config from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Internal helpers (schema private: not exposed, no API role may use it)
-- ---------------------------------------------------------------------------
create function private.payments_mode() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select payments_mode from public.app_settings where id = 1), 'simulated');
$$;

-- The booking functions identify the customer with auth.uid(). A service-role caller has no
-- user, so the checkout functions put the customer into the request claims for the duration of
-- the booking call and restore the caller's claims afterwards. Transaction-local: nothing
-- leaks into another request, and an error undoes it with everything else.
create function private.act_as(p_user uuid) returns text[]
language plpgsql set search_path = '' as $$
declare prev text[] := array[current_setting('request.jwt.claims', true),
                             current_setting('request.jwt.claim.sub', true),
                             current_setting('request.jwt.claim.role', true)];
begin
  if p_user is null then raise exception 'Missing user'; end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  return prev;
end $$;

create function private.act_restore(p_prev text[]) returns void
language plpgsql set search_path = '' as $$
begin
  perform set_config('request.jwt.claims', coalesce(p_prev[1], ''), true);
  perform set_config('request.jwt.claim.sub', coalesce(p_prev[2], ''), true);
  perform set_config('request.jwt.claim.role', coalesce(p_prev[3], ''), true);
end $$;

create function private.cents(p_amount numeric) returns integer
language sql immutable set search_path = '' as $$ select round(p_amount * 100)::integer; $$;

create function private.money(p_amount numeric) returns text
language sql immutable set search_path = '' as $$ select '$' || to_char(abs(p_amount), 'FM999,990.00'); $$;

create function private.clean_brand(p_brand text) returns text
language sql immutable set search_path = '' as $$
  select nullif(left(btrim(regexp_replace(lower(coalesce(p_brand, '')), '[^a-z0-9_ ]', '', 'g')), 20), '');
$$;

create function private.card_label(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select initcap(replace(coalesce(card_brand, 'card'), '_', ' ')) || ' •••• ' || card_last4
                   from public.profiles where id = p_user and card_last4 is not null), 'Card on file');
$$;

-- Inserts a task unless a live one already exists for the job and kind (or, for a refund with
-- no job, for the intent). Returns the new id, or NULL when one was already there.
create function private.queue_task(
  p_job uuid, p_session uuid, p_customer uuid, p_kind text, p_amount numeric, p_intent text
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.payment_tasks (job_id, checkout_session_id, customer_id, kind, amount, stripe_intent_id)
  values (p_job, p_session, p_customer, p_kind, p_amount, p_intent)
  on conflict do nothing
  returning id into v_id;
  return v_id;
end $$;

-- A job row is about to go (deleted directly, or with its customer's account). Money state
-- must not go with it:
--   * deposit paid on a booking that never started          -> a refund is queued;
--   * a refund not yet sent                                  -> kept, detached from the job;
--   * a charge that is with Stripe right now (processing)    -> kept, detached; if it turns out
--     to have succeeded it is recorded and refunded in full (apply_task_result);
--   * an unpaid balance / deposit of a completed clean       -> kept, detached and failed, on
--     the owner's list (owner_overview().unpaid_detached; write-off only — there is nobody
--     left to charge);
--   * everything else (finished tasks, charges for work that will not happen) -> removed.
-- Detached tasks carry no job, payment, customer or checkout reference, so nothing here
-- depends on the order in which the cascades run.
create function private.release_job_money(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; v_intent text; v_owed numeric; r record;
begin
  select * into j from jobs where id = p_job_id;
  if j.id is null then return; end if;
  if j.payments_mode = 'stripe' and j.status in ('open', 'accepted') and j.deposit_status = 'paid' and j.deposit_amount > 0
     and not exists (select 1 from payment_tasks where job_id = j.id and kind = 'refund') then
    select stripe_payment_intent_id into v_intent from payments
    where job_id = j.id and kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id is not null;
    if v_intent is not null then
      perform private.queue_task(null, null, null, 'refund', j.deposit_amount, v_intent);
    end if;
  end if;
  -- Removed: finished tasks, and charges for work that will not happen — but only those that
  -- are certainly not with Stripe. A processing or outcome-unknown charge may have taken
  -- money: it is always kept (detached below) so a late success can be recorded and refunded.
  delete from payment_tasks
  where job_id = j.id
    and (status in ('done', 'cancelled')
         or (kind in ('balance', 'deposit_visit') and status in ('queued', 'failed') and not outcome_unknown
             and j.status <> 'completed'));
  select coalesce(sum(amount), 0) into v_owed from payment_tasks
  where job_id = j.id and kind in ('balance', 'deposit_visit') and status in ('queued', 'failed') and not outcome_unknown;
  if v_owed > 0 then
    update payment_tasks set status = 'failed', last_error = 'The account was deleted before this was paid', updated_at = now()
    where job_id = j.id and kind in ('balance', 'deposit_visit') and status in ('queued', 'failed') and not outcome_unknown;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'An unpaid amount was left behind',
        format('A clean was removed with %s still unpaid. It is on your unpaid list to write off.', private.money(v_owed)), null);
    end loop;
  end if;
  update payment_tasks set job_id = null, payment_id = null, customer_id = null, checkout_session_id = null, updated_at = now()
  where job_id = j.id;
end $$;

create function public.jobs_release_money() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform private.release_job_money(old.id);
  return old;
end $$;
create trigger jobs_release_money before delete on public.jobs
  for each row execute function public.jobs_release_money();

-- Account deletion: handled before any cascade runs, while every row is still there.
create function public.profiles_release_money() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id from jobs where customer_id = old.id order by id loop
    perform private.release_job_money(r.id);
  end loop;
  -- Paid at Stripe, never booked: the money goes back.
  for r in select * from checkout_sessions
           where customer_id = old.id and status = 'paid' and coalesce(paid_amount_cents, 0) > 0
                 and stripe_payment_intent_id is not null loop
    perform private.queue_task(null, null, null, 'refund', r.paid_amount_cents / 100.0, r.stripe_payment_intent_id);
  end loop;
  update payment_tasks set checkout_session_id = null, updated_at = now()
  where checkout_session_id in (select id from checkout_sessions where customer_id = old.id);
  update payment_tasks set customer_id = null, updated_at = now() where customer_id = old.id;
  return old;
end $$;
create trigger profiles_release_money before delete on public.profiles
  for each row execute function public.profiles_release_money();

-- Stripe will not charge less than 50 cents. Smaller amounts are waived, never queued.
create function private.chargeable_cents(p_amount numeric) returns integer
language sql immutable set search_path = '' as $$
  select case when round(coalesce(p_amount, 0) * 100) < 50 then 0 else round(p_amount * 100)::integer end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Hand-off to /api/payments/run (mirrors the notification hand-off in 20261130000017)
-- ---------------------------------------------------------------------------
-- Run from the SQL editor:  select private.set_payments_config('https://<app>/api/payments/run', '<PAYMENTS_SECRET>');
-- Both NULL switches the hand-off off again.
create function private.set_payments_config(p_url text, p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_url is null and p_secret is null then
    delete from private.payments_config where id = 1;
    return;
  end if;
  if p_url is null or p_url !~ '^https://[^[:space:]]+$' then
    raise exception 'The payments URL must start with https://';
  end if;
  if p_secret is null or char_length(p_secret) < 16 then
    raise exception 'Use a secret of at least 16 characters';
  end if;
  insert into private.payments_config (id, run_url, secret) values (1, p_url, p_secret)
  on conflict (id) do update set run_url = excluded.run_url, secret = excluded.secret;
end $$;

-- Does nothing (and never raises) unless the config row is set and pg_net is installed.
create function private.kick_payments() returns boolean
language plpgsql security definer set search_path = '' as $$
declare cfg private.payments_config%rowtype;
begin
  select * into cfg from private.payments_config where id = 1;
  if cfg.run_url is null or cfg.secret is null or to_regnamespace('net') is null then
    return false;
  end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3)'
    using cfg.run_url,
          jsonb_build_object('Content-Type', 'application/json', 'x-payments-secret', cfg.secret),
          '{}'::jsonb;
  return true;
exception when others then
  raise warning 'clearsweep: payments hand-off failed (%)', sqlerrm;
  return false;
end $$;

-- At most one request per transaction; the route drains everything due.
create function private.kick_payments_once() returns void
language plpgsql security definer set search_path = '' as $$
declare v_xid text := pg_catalog.pg_current_xact_id()::text;
begin
  if current_setting('clearsweep.payments_xid', true) is distinct from v_xid then
    if private.kick_payments() then
      perform set_config('clearsweep.payments_xid', v_xid, true);
    end if;
  end if;
exception when others then
  null;
end $$;

create function private.payment_tasks_kick() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.kick_payments_once();
  return null;
end $$;

create trigger payment_tasks_kick after insert on public.payment_tasks
  for each statement execute function private.payment_tasks_kick();

-- An attempt is only safe to repeat while Stripe still remembers its idempotency key (24 hours).
-- A task still processing 23 hours after its attempt started is taken out of the automatic
-- path for good: failed, flagged outcome_unknown, shown to the owner, never charged again
-- unless the owner has checked Stripe (owner_resolve_unknown_payment). The attempt counts as
-- used, so any later attempt gets a new key. Lock order: job, then task.
create function private.park_unknown_tasks() returns integer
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
    -- 'checking' tells the customer's screen there is nothing for them to do yet.
    if t.kind = 'balance' then
      update jobs set balance_status = 'checking' where id = t.job_id and status <> 'cancelled';
    elsif t.kind = 'deposit_visit' then
      update jobs set deposit_status = 'checking' where id = t.job_id and status <> 'cancelled';
    end if;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'Check a payment in Stripe',
        format('We never heard back about a %s %s. Look it up in Stripe before retrying or marking it paid.',
               private.money(t.amount), case t.kind when 'refund' then 'refund' when 'balance' then 'balance charge' else 'visit deposit charge' end),
        t.job_id);
    end loop;
    n := n + 1;
  end loop;
  return n;
end $$;

-- Cron: a checkout marked paid more than 15 minutes ago and still not booked is finalized here
-- with what was recorded when it was paid (pay_mark_checkout_paid keeps that amount down to
-- what Stripe still holds): booked if the booking is still valid and the amount is the
-- deposit, otherwise closed with the refund of what is held queued — pay_finalize_checkout
-- decides, as for any other caller. If it cannot be finalized at all it is tried again on
-- every run, and after 24 hours it is no longer booked: it is closed and refunded.
-- The owner is told once when it is first stuck or refunded, and once more if the 24-hour
-- refund happens.
create function private.sweep_paid_checkouts() returns integer
language plpgsql security definer set search_path = public as $$
declare s checkout_sessions%rowtype; res jsonb; v_task uuid; v_body text; r record; n integer := 0;
begin
  for s in select * from checkout_sessions
           where status = 'paid' and paid_at < now() - interval '15 minutes' order by paid_at, id
  loop
    res := null; v_body := null;
    n := n + 1;
    if s.paid_at < now() - interval '24 hours' then
      -- Too old to book on anybody's behalf: the money goes back.
      perform 1 from checkout_sessions where id = s.id and status = 'paid' for update;
      continue when not found;
      v_task := private.refund_unbooked(s.id, s.customer_id, s.stripe_payment_intent_id, s.paid_amount_cents);
      update checkout_sessions set status = 'failed', fail_status = 'quote_changed',
        fail_reason = 'Not booked within 24 hours of payment', refund_task_id = v_task, alerted_at = now(), updated_at = now()
      where id = s.id;
      v_body := format('A customer paid %s a day ago and the clean was never booked. The app is refunding it now. Do not refund it in Stripe yourself.',
                       private.money(s.paid_amount_cents / 100.0));
    else
      begin
        res := public.pay_finalize_checkout(s.id, s.stripe_payment_intent_id, s.paid_amount_cents, s.paid_brand, s.paid_last4);
      exception when others then
        res := null;
      end;
      continue when res ->> 'status' = 'booked' or s.alerted_at is not null;
      update checkout_sessions set alerted_at = now() where id = s.id;
      v_body := case when res is null
        then format('A customer paid %s but the booking has not gone through yet. Do not refund it in Stripe yourself: the app refunds it if it cannot be booked within 24 hours.',
                    private.money(s.paid_amount_cents / 100.0))
        else format('A customer paid %s but the clean could no longer be booked. Do not refund it in Stripe yourself: the app is refunding it.',
                    private.money(s.paid_amount_cents / 100.0)) end;
    end if;
    for r in select id from profiles where role = 'owner' order by id loop
      perform public.notify(r.id, 'payment_failed', 'A paid checkout was not booked', v_body, null);
    end loop;
  end loop;
  return n;
exception when others then
  raise warning 'clearsweep: paid checkout sweep failed (%)', sqlerrm;
  return n;
end $$;

-- Cron, every 5 minutes: close checkout sessions nobody paid, forget old webhook ids, and ask
-- the app to run while something is due (or stuck in processing).
create function private.flush_payments() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.checkout_sessions set status = 'expired', updated_at = now()
  where status = 'open' and expires_at < now();
  delete from public.stripe_events where received_at < now() - interval '90 days';
  perform private.park_unknown_tasks();
  perform private.sweep_paid_checkouts();
  if exists (select 1 from public.payment_tasks
             where (status = 'queued' and next_attempt_at <= now())
                or (status = 'processing' and claimed_at < now() - interval '10 minutes'
                    and (job_id is not null or kind = 'refund'))) then
    return private.kick_payments();
  end if;
  return false;
end $$;

-- SQL editor only. Stripe mode is refused until go_live() has run.
create function private.set_payments_mode(p_mode text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_mode is null or p_mode not in ('simulated', 'stripe') then
    raise exception 'Choose simulated or stripe';
  end if;
  if p_mode = 'stripe' and (select live from public.app_settings where id = 1) is not true then
    raise exception 'Run go_live() before switching on real payments';
  end if;
  update public.app_settings set payments_mode = p_mode where id = 1;
end $$;

-- ---------------------------------------------------------------------------
-- 5. confirm_clean: the client cannot book in stripe mode
-- ---------------------------------------------------------------------------
-- The endpoint from 20261130000018 keeps its body under a name no API role may call;
-- pay_prepare_checkout() and pay_finalize_checkout() use it, so a paid booking is validated
-- and written by exactly the code a simulated booking uses.
alter function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
  rename to confirm_clean_checked;
revoke execute on function public.confirm_clean_checked(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text)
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
  if private.payments_mode() = 'stripe' then
    raise exception 'Online payment is required to book';
  end if;
  return public.confirm_clean_checked(p_request_id, p_expected_total, p_expected_deposit, p_expected_cancel_hours,
    p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition,
    p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms, p_plan, p_card_last4);
end $$;

-- Books from a stored checkout payload as the current auth.uid(). The expected figures are
-- passed separately: the customer's own at prepare time, the session's at finalize time.
create function private.checkout_book(
  p_request_id uuid, p jsonb, p_total numeric, p_deposit numeric, p_cancel_hours numeric
) returns uuid
language plpgsql security definer set search_path = public as $$
begin
  return public.confirm_clean_checked(p_request_id, p_total, p_deposit, p_cancel_hours,
    p ->> 'p_booking_type', p ->> 'p_tier', p ->> 'p_address',
    (p ->> 'p_lat')::double precision, (p ->> 'p_lng')::double precision,
    (p ->> 'p_sqft')::integer, (p ->> 'p_bedrooms')::integer, (p ->> 'p_bathrooms')::numeric,
    case when jsonb_typeof(p -> 'p_flooring') = 'array'
         then array(select jsonb_array_elements_text(p -> 'p_flooring')) end,
    p ->> 'p_condition', (p ->> 'p_scheduled_window')::timestamptz, (p ->> 'p_scheduled_end')::timestamptz,
    p ->> 'p_layout_notes', p -> 'p_rooms', p ->> 'p_plan', coalesce(nullif(p ->> 'p_card_last4', ''), '4242'));
end $$;

-- Refuses a payload whose values cannot even be read, with one plain message.
create function private.checkout_payload_ok(p jsonb) returns boolean
language plpgsql stable set search_path = '' as $$
begin
  if jsonb_typeof(p) is distinct from 'object' then return false; end if;
  if p ? 'p_rooms' and jsonb_typeof(p -> 'p_rooms') not in ('array', 'null') then return false; end if;
  if p ? 'p_flooring' and jsonb_typeof(p -> 'p_flooring') not in ('array', 'null') then return false; end if;
  if exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p -> 'p_flooring') = 'array' then p -> 'p_flooring' else '[]'::jsonb end) f
             where jsonb_typeof(f) <> 'string') then return false; end if;
  perform (p ->> 'p_lat')::double precision, (p ->> 'p_lng')::double precision, (p ->> 'p_sqft')::integer,
          (p ->> 'p_bedrooms')::integer, (p ->> 'p_bathrooms')::numeric(3, 1),
          (p ->> 'p_scheduled_window')::timestamptz, (p ->> 'p_scheduled_end')::timestamptz,
          (p ->> 'p_expected_total')::numeric(10, 2), (p ->> 'p_expected_deposit')::numeric(10, 2),
          (p ->> 'p_expected_cancel_hours')::numeric;
  return true;
exception when others then
  return false;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Checkout: prepare, attach, finalize (service role only)
-- ---------------------------------------------------------------------------
create function public.pay_prepare_checkout(p_user uuid, p_request_id uuid, p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s checkout_sessions%rowtype; j jobs%rowtype; v_prev text[]; v_job uuid; v_superseded text;
  v_email text; v_name text; v_customer text;
begin
  if p_user is null or p_request_id is null then raise exception 'Missing checkout reference'; end if;
  if private.payments_mode() <> 'stripe' then raise exception 'Online payment is not available'; end if;
  select p.full_name, u.email into v_name, v_email
  from profiles p left join auth.users u on u.id = p.id
  where p.id = p_user and p.role = 'customer';
  if not found then raise exception 'Only customers can book'; end if;

  insert into checkout_sessions (id, customer_id, payload)
  values (p_request_id, p_user, coalesce(p_payload, '{}'::jsonb))
  on conflict (id) do nothing;
  select * into s from checkout_sessions where id = p_request_id for update;
  -- Somebody else's request id looks exactly like an unknown one.
  if s.customer_id <> p_user then raise exception 'Checkout not found'; end if;
  if s.status = 'booked' and s.job_id is not null then
    return jsonb_build_object('status', 'booked', 'request_id', s.id, 'job_id', s.job_id);
  end if;
  select id into v_job from jobs where customer_id = p_user and booking_request_id = p_request_id;
  if v_job is not null then
    return jsonb_build_object('status', 'booked', 'request_id', s.id, 'job_id', v_job);
  end if;
  if s.status in ('failed', 'booked', 'paid') then
    raise exception using errcode = 'CS006', message = 'This checkout has ended. Review your booking and try again.';
  end if;

  if not private.checkout_payload_ok(p_payload) then raise exception 'Invalid booking details'; end if;
  if (p_payload -> 'consent') is distinct from 'true'::jsonb then
    raise exception 'Please authorise the card to continue';
  end if;

  -- The real booking, as the customer, inside a block that is always rolled back: every rule
  -- confirm_clean applies is applied (and raises as it would), and nothing is written.
  v_prev := private.act_as(p_user);
  begin
    v_job := private.checkout_book(p_request_id, p_payload, (p_payload ->> 'p_expected_total')::numeric,
               (p_payload ->> 'p_expected_deposit')::numeric, (p_payload ->> 'p_expected_cancel_hours')::numeric);
    select * into strict j from jobs where id = v_job;
    raise exception using errcode = 'CSDRY', message = 'dry run';
  exception when sqlstate 'CSDRY' then
    null;
  end;
  perform private.act_restore(v_prev);

  -- An intent made for a different amount is never reused.
  if s.stripe_payment_intent_id is not null
     and private.chargeable_cents(s.deposit) is distinct from private.chargeable_cents(j.deposit_amount) then
    v_superseded := s.stripe_payment_intent_id;
  end if;
  update checkout_sessions set
    payload = p_payload, quote = j.quote, total = j.estimated_price, deposit = j.deposit_amount,
    stripe_payment_intent_id = case when v_superseded is null then stripe_payment_intent_id end,
    superseded_intents = case when v_superseded is null then superseded_intents
                              else array_append(superseded_intents, v_superseded) end,
    status = 'open', consent_at = now(), updated_at = now(), expires_at = now() + interval '2 hours'
  where id = s.id
  returning * into s;

  select customer_id into v_customer from private.stripe_customers where user_id = p_user;
  return jsonb_build_object(
    'status', 'open', 'request_id', s.id, 'quote', s.quote,
    'total', s.total, 'deposit', s.deposit,
    'total_cents', private.cents(s.total), 'deposit_cents', private.chargeable_cents(s.deposit),
    'intent_type', case when private.chargeable_cents(s.deposit) > 0 then 'payment' else 'setup' end,
    'stripe_customer_id', v_customer, 'stripe_payment_intent_id', s.stripe_payment_intent_id,
    'superseded_intent_id', v_superseded, 'email', v_email, 'full_name', v_name, 'expires_at', s.expires_at);
end $$;

-- What the complete route needs to find the intent to verify. NULL for an unknown request id
-- and for somebody else's alike.
create function public.pay_checkout(p_user uuid, p_request_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('status', s.status, 'job_id', s.job_id,
           'stripe_payment_intent_id', s.stripe_payment_intent_id, 'deposit_cents', private.chargeable_cents(s.deposit),
           'superseded_intent_ids', to_jsonb(s.superseded_intents))
  from checkout_sessions s
  where s.id = p_request_id and s.customer_id = p_user;
$$;

create function public.pay_attach_checkout_intent(
  p_request_id uuid, p_user uuid, p_intent_id text, p_stripe_customer_id text
) returns void
language plpgsql security definer set search_path = public as $$
declare s checkout_sessions%rowtype;
begin
  if coalesce(p_intent_id, '') = '' or coalesce(p_stripe_customer_id, '') = '' then
    raise exception 'Missing payment reference';
  end if;
  select * into s from checkout_sessions where id = p_request_id for update;
  if s.id is null or p_user is null or s.customer_id <> p_user or s.status <> 'open' or s.expires_at <= now() then
    raise exception 'Checkout not found';
  end if;
  insert into private.stripe_customers (user_id, customer_id) values (p_user, p_stripe_customer_id)
  on conflict do nothing;
  if (select customer_id from private.stripe_customers where user_id = p_user) is distinct from p_stripe_customer_id then
    raise exception using errcode = 'CS007', message = 'Your payment details changed. Please try again.';
  end if;
  if s.stripe_payment_intent_id is distinct from p_intent_id then
    if p_intent_id = any (s.superseded_intents)
       or exists (select 1 from checkout_sessions where stripe_payment_intent_id = p_intent_id)
       or exists (select 1 from payments where stripe_payment_intent_id = p_intent_id) then
      raise exception 'This payment belongs to another checkout';
    end if;
    update checkout_sessions set
      stripe_payment_intent_id = p_intent_id,
      superseded_intents = case when s.stripe_payment_intent_id is null then superseded_intents
                                else array_append(superseded_intents, s.stripe_payment_intent_id) end,
      updated_at = now()
    where id = s.id;
  end if;
end $$;

-- Money arrived but no booking can be made for it: queue its refund in the same transaction.
-- (A SetupIntent moved no money: nothing to refund.) Returns the task id, new or existing.
create function private.refund_unbooked(p_session uuid, p_customer uuid, p_intent text, p_amount_cents integer) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_task uuid;
begin
  if coalesce(p_amount_cents, 0) <= 0 then return null; end if;
  v_task := private.queue_task(null, p_session, p_customer, 'refund', p_amount_cents / 100.0, p_intent);
  if v_task is null then
    select id into v_task from public.payment_tasks
    where kind = 'refund' and job_id is null and stripe_intent_id = p_intent;
  end if;
  return v_task;
end $$;

-- Called by the routes the moment Stripe says the intent succeeded, in its own transaction,
-- before pay_finalize_checkout(). It makes "paid, not booked yet" a fact the database knows,
-- so that if the finalize call never completes, the cron sweep finishes the job (books, or
-- refunds) and the owner hears about it. A no-op for anything but the session's current
-- intent on a session that is still open.
create function public.pay_mark_checkout_paid(
  p_request_id uuid, p_intent_id text, p_amount_cents integer, p_card_brand text, p_card_last4 text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_request_id is null or coalesce(p_intent_id, '') = '' or p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'Missing payment reference';
  end if;
  update checkout_sessions set status = 'paid', paid_at = now(), paid_amount_cents = p_amount_cents,
    paid_brand = private.clean_brand(p_card_brand),
    paid_last4 = case when p_card_last4 ~ '^[0-9]{4}$' then p_card_last4 end, updated_at = now()
  where id = p_request_id and stripe_payment_intent_id = p_intent_id and status in ('open', 'expired');
  if found then return; end if;
  -- Already marked: the amount Stripe still holds can only have gone down since (somebody
  -- refunded part or all of it in Stripe). The lower figure replaces the stored one, so the
  -- sweep never books against money that has gone back.
  update checkout_sessions set paid_amount_cents = p_amount_cents, updated_at = now()
  where id = p_request_id and stripe_payment_intent_id = p_intent_id and status = 'paid'
    and p_amount_cents < paid_amount_cents;
end $$;

create function public.pay_finalize_checkout(
  p_request_id uuid, p_intent_id text, p_amount_cents integer, p_card_brand text, p_card_last4 text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s checkout_sessions%rowtype; j jobs%rowtype; v_prev text[]; v_job uuid; v_task uuid;
  v_fail text; v_reason text; v_brand text := private.clean_brand(p_card_brand);
  v_last4 text := case when p_card_last4 ~ '^[0-9]{4}$' then p_card_last4 end; n integer;
begin
  if p_request_id is null or coalesce(p_intent_id, '') = '' or p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'Missing payment reference';
  end if;
  -- The row lock makes the client's call and the webhook's call take turns.
  select * into s from checkout_sessions where id = p_request_id for update;
  if s.id is null then raise exception 'Checkout not found'; end if;

  if s.stripe_payment_intent_id is distinct from p_intent_id then
    -- An earlier intent of this checkout that was paid anyway: refund it, leave the session
    -- (and its current intent) alone. Anything else is not ours to touch.
    if not (p_intent_id = any (s.superseded_intents)) then
      raise exception 'This payment does not belong to this checkout';
    end if;
    v_task := private.refund_unbooked(s.id, s.customer_id, p_intent_id, p_amount_cents);
    return jsonb_build_object('job_id', null, 'status', 'amount_mismatch',
      'reason', 'This payment was replaced by a newer one', 'refund_task_id', v_task);
  end if;

  if s.status = 'booked' and s.job_id is not null then
    return jsonb_build_object('job_id', s.job_id, 'status', 'booked', 'reason', null, 'refund_task_id', null);
  end if;
  if s.status = 'failed' then
    return jsonb_build_object('job_id', null, 'status', coalesce(s.fail_status, 'quote_changed'),
      'reason', s.fail_reason, 'refund_task_id', s.refund_task_id);
  end if;
  if s.status = 'booked' then raise exception 'Checkout not found'; end if; -- its job was deleted

  if s.deposit is null or private.chargeable_cents(s.deposit) <> p_amount_cents then
    v_fail := 'amount_mismatch';
    v_reason := 'The amount paid does not match the deposit';
  else
    -- The same booking code as a simulated checkout, as the customer, against the figures the
    -- customer paid for. A changed price is CS001 there; any refusal leaves no job behind.
    v_prev := private.act_as(s.customer_id);
    begin
      v_job := private.checkout_book(s.id, s.payload, s.total, s.deposit, (s.quote ->> 'cancel_free_hours')::numeric);
      select * into strict j from jobs where id = v_job;
      if private.chargeable_cents(j.deposit_amount) <> p_amount_cents then
        raise exception using errcode = 'CS001', message = 'Your quote changed. Review the updated estimate before confirming.';
      end if;
    exception when others then
      -- Only refusals written for the customer close the checkout; anything else (deadlock,
      -- a bug) is raised so the caller retries instead of refunding a good payment.
      if sqlstate <> 'P0001' and sqlstate not like 'CS%' then raise; end if;
      v_job := null;
      v_fail := 'quote_changed';
      v_reason := sqlerrm;
    end;
    perform private.act_restore(v_prev);
  end if;

  if v_fail is not null then
    v_task := private.refund_unbooked(s.id, s.customer_id, p_intent_id, p_amount_cents);
    update checkout_sessions set status = 'failed', fail_status = v_fail, fail_reason = left(v_reason, 300),
      refund_task_id = v_task, updated_at = now()
    where id = s.id;
    return jsonb_build_object('job_id', null, 'status', v_fail, 'reason', left(v_reason, 300), 'refund_task_id', v_task);
  end if;

  update profiles set card_brand = coalesce(v_brand, card_brand), card_last4 = coalesce(v_last4, card_last4),
    card_consent_at = coalesce(s.consent_at, now())
  where id = s.customer_id;
  update jobs set payments_mode = 'stripe', deposit_status = 'paid' where id = v_job;
  -- A deposit under 50 cents cannot be charged: it is waived (shown, never counted as paid).
  update payments set
    status = case when p_amount_cents = 0 and amount > 0 then 'cancelled' else 'succeeded' end,
    stripe_payment_intent_id = case when p_amount_cents > 0 then p_intent_id end,
    method_label = case when p_amount_cents = 0 and amount > 0 then 'Waived (under $0.50)' else private.card_label(s.customer_id) end,
    updated_at = now()
  where job_id = v_job and kind = 'deposit';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'Booking did not record exactly one deposit'; end if;
  update checkout_sessions set status = 'booked', job_id = v_job, updated_at = now() where id = s.id;
  return jsonb_build_object('job_id', v_job, 'status', 'booked', 'reason', null, 'refund_task_id', null);
end $$;

-- What a completed card clean still owes: its price less everything kept so far (succeeded
-- charges and offline payments, less refunds sent or on their way).
create function private.job_owed(p_job_id uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select j.estimated_price
       - (select coalesce(sum(p.amount), 0) from payments p
          where p.job_id = j.id and p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment'))
       - (select coalesce(sum(p.amount), 0) from payments p
          where p.job_id = j.id and p.kind = 'refund' and p.status in ('pending', 'refunded', 'succeeded'))
  from jobs j where j.id = p_job_id;
$$;

-- Lowers a waiting charge of a completed clean to what is still owed (never raises it), or
-- waives it when that is under 50 cents. Only for a task that is certainly not with Stripe:
-- queued, or failed after a definite decline — never processing, never outcome-unknown, whose
-- amount is the amount Stripe was asked for. The caller holds the row lock on the job.
create function private.trim_charge_to_owed(p_task_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare t payment_tasks%rowtype; j jobs%rowtype; v_owed numeric;
begin
  select * into t from payment_tasks where id = p_task_id for update;
  if t.id is null or t.job_id is null or t.kind not in ('balance', 'deposit_visit')
     or t.status not in ('queued', 'failed') or t.outcome_unknown then
    return;
  end if;
  select * into j from jobs where id = t.job_id;
  if j.status <> 'completed' then return; end if;
  v_owed := private.job_owed(j.id);
  if v_owed >= t.amount then return; end if;
  if private.chargeable_cents(v_owed) = 0 then
    update payment_tasks set status = 'cancelled', updated_at = now() where id = t.id;
    update payments set status = 'cancelled', updated_at = now(),
      method_label = case when v_owed > 0 then 'Waived (under $0.50)' else method_label end
    where id = t.payment_id and status in ('pending', 'failed');
    if t.kind = 'balance' then
      update jobs set balance_status = 'paid' where id = j.id;
    else
      update jobs set deposit_status = 'paid' where id = j.id;
    end if;
    return;
  end if;
  update payment_tasks set amount = v_owed, updated_at = now() where id = t.id;
  update payments set amount = v_owed, updated_at = now() where id = t.payment_id and status in ('pending', 'failed');
end $$;

-- Before tasks are handed out: a waiting charge of a completed clean is brought down to what
-- is owed now (a deposit declined before the price was approved below it, a retry after the
-- owner found no charge in Stripe). Lock order: job, then task.
create function private.trim_due_charges() returns void
language plpgsql security definer set search_path = public as $$
declare c record;
begin
  for c in select t.id, t.job_id from payment_tasks t join jobs j on j.id = t.job_id
           where t.status = 'queued' and t.next_attempt_at <= now() and t.kind in ('balance', 'deposit_visit')
             and j.status = 'completed'
           order by t.id
  loop
    perform 1 from jobs where id = c.job_id for update;
    perform private.trim_charge_to_owed(c.id);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Approval, cancellation and no-show follow the job's money path
-- ---------------------------------------------------------------------------
-- Simulated jobs: unchanged from 20261127000010. Stripe jobs: the balance becomes a pending
-- payment and a task; the job still completes.
create or replace function public.finalize_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_job jobs%rowtype; pl subscription_plans%rowtype; v_balance numeric; v_credits int := 0; v_activated text;
  v_stripe boolean; v_task uuid; v_payment uuid; v_intent text;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.status <> 'pending_review' then raise exception 'Job is not awaiting review'; end if;
  v_stripe := v_job.payments_mode = 'stripe';
  v_balance := v_job.estimated_price - v_job.deposit_amount;
  if not v_stripe then
    update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null where id = p_job_id;
    if v_balance <> 0 then
      insert into payments (job_id, customer_id, amount, kind) values (p_job_id, v_job.customer_id, v_balance, 'balance');
    end if;
  else
    update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null,
      balance_status = case when private.chargeable_cents(v_balance) > 0 then 'due' else 'paid' end
    where id = p_job_id;
    if v_balance > 0 and private.chargeable_cents(v_balance) = 0 then
      -- Under 50 cents cannot be charged: waived, shown on the receipt, never counted as paid.
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (p_job_id, v_job.customer_id, v_balance, 'balance', 'cancelled', 'Waived (under $0.50)');
    elsif v_balance < 0 and v_job.deposit_status is distinct from 'paid' then
      -- The price ended below a deposit that has not been collected yet: collect what is owed,
      -- not the deposit. Only a task that is certainly not with Stripe is rewritten (queued, or
      -- failed after a definite decline). A processing or outcome-unknown task keeps the amount
      -- that was sent to Stripe: if it turns out to have been charged, that amount is recorded
      -- and the excess refunded (apply_task_result).
      perform private.trim_charge_to_owed(id) from payment_tasks
      where job_id = p_job_id and kind = 'deposit_visit'; -- the function leaves processing / unknown ones alone
    elsif v_balance > 0 then
      v_task := private.queue_task(p_job_id, null, v_job.customer_id, 'balance', v_balance, null);
      if v_task is null then raise exception 'A balance payment already exists for this clean'; end if;
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (p_job_id, v_job.customer_id, v_balance, 'balance', 'pending', private.card_label(v_job.customer_id))
      returning id into v_payment;
      update payment_tasks set payment_id = v_payment where id = v_task;
    elsif v_balance < 0 and v_job.deposit_status = 'paid' then
      -- An approved scope change brought the price below the deposit: return the difference.
      select stripe_payment_intent_id into v_intent from payments
      where job_id = p_job_id and kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id is not null;
      if v_intent is not null then
        v_task := private.queue_task(p_job_id, null, v_job.customer_id, 'refund', -v_balance, v_intent);
        if v_task is not null then
          insert into payments (job_id, customer_id, amount, kind, status, method_label)
          values (p_job_id, v_job.customer_id, v_balance, 'refund', 'pending', private.card_label(v_job.customer_id))
          returning id into v_payment;
          update payment_tasks set payment_id = v_payment where id = v_task;
        end if;
      end if;
    end if;
  end if;
  if v_job.booking_type = 'baseline_deep' then
    if v_job.plan_id is not null then
      select * into pl from subscription_plans where id = v_job.plan_id;
      v_credits := pl.deep_credits_per_year; v_activated := v_job.plan_id;
    end if;
    update profiles set baseline_job_id = p_job_id,
      subscription_status = case when v_job.plan_id is not null then 'active' else subscription_status end,
      subscription_plan = coalesce(v_job.plan_id, subscription_plan),
      clean_credits = clean_credits + v_credits
    where id = v_job.customer_id;
  end if;
  return jsonb_build_object('job_id', p_job_id, 'balance_charged', v_balance, 'baseline_locked', v_job.booking_type = 'baseline_deep',
    'plan_activated', v_activated, 'credits_added', v_credits);
end $$;

-- The deposit side of a cancellation. The refund-or-forfeit decision is the caller's and is
-- unchanged; this only records it. The caller holds the row lock on the job.
--   simulated job: the refund / forfeit row, exactly as before.
--   stripe job:    refund  -> a pending refund payment + a refund task against the deposit intent;
--                  forfeit -> a forfeit row (the money was already taken);
--                  deposit never collected (plan visit still due) -> nothing to record.
create function private.cancel_deposit(p_job_id uuid, p_refund boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_intent text; v_task uuid; v_payment uuid; v_taken boolean;
begin
  select * into v_job from jobs where id = p_job_id;
  if v_job.payments_mode <> 'stripe' then
    insert into payments (job_id, customer_id, amount, kind)
    values (v_job.id, v_job.customer_id, case when p_refund then -v_job.deposit_amount else v_job.deposit_amount end,
            case when p_refund then 'refund' else 'forfeit' end);
    return;
  end if;
  if v_job.deposit_amount <= 0 then return; end if;
  v_taken := v_job.deposit_status = 'paid'
             and exists (select 1 from payments where job_id = v_job.id and kind in ('deposit', 'adjustment')
                                                  and status = 'succeeded' and amount > 0);
  if not v_taken then
    -- Nothing was collected (a plan visit whose deposit is still due, or a waived deposit), so
    -- there is nothing to refund. A late cancellation or no-show would have kept the deposit:
    -- that is recorded as a forfeit that was *not collected*, for the owner to decide about
    -- (owner_overview().uncollected_forfeits). It is never charged automatically.
    if not p_refund and v_job.deposit_status in ('due', 'failed', 'checking') then
      insert into payments (job_id, customer_id, amount, kind, status, method_label)
      values (v_job.id, v_job.customer_id, v_job.deposit_amount, 'forfeit', 'cancelled', 'Not collected');
    end if;
    return;
  end if;
  if not p_refund then
    insert into payments (job_id, customer_id, amount, kind, method_label)
    values (v_job.id, v_job.customer_id, v_job.deposit_amount, 'forfeit', private.card_label(v_job.customer_id));
    return;
  end if;
  select stripe_payment_intent_id into v_intent from payments
  where job_id = v_job.id and kind = 'deposit' and status = 'succeeded' and stripe_payment_intent_id is not null;
  if v_intent is null then
    -- Paid some other way (marked paid offline): the owner returns it by hand.
    insert into payments (job_id, customer_id, amount, kind, status, failure_message, method_label)
    values (v_job.id, v_job.customer_id, -v_job.deposit_amount, 'refund', 'failed',
            'No online payment to refund. Refund this deposit by hand.', 'Paid offline');
    return;
  end if;
  v_task := private.queue_task(v_job.id, null, v_job.customer_id, 'refund', v_job.deposit_amount, v_intent);
  if v_task is null then return; end if; -- a refund for this job is already on its way
  insert into payments (job_id, customer_id, amount, kind, status, method_label)
  values (v_job.id, v_job.customer_id, -v_job.deposit_amount, 'refund', 'pending', private.card_label(v_job.customer_id))
  returning id into v_payment;
  update payment_tasks set payment_id = v_payment where id = v_task;
end $$;

-- Unchanged from 20261128000012 except that the deposit row is written by cancel_deposit().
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
  perform private.cancel_deposit(v_job.id, refunded);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason where id = v_job.id;
  return jsonb_build_object('refunded', refunded, 'deposit', v_job.deposit_amount, 'hours_before', round(hrs, 1),
    'cancel_free_hours', free_hours);
end $$;

-- Unchanged from 20261130000017 except that the deposit row is written by cancel_deposit().
create or replace function public.owner_close_job(p_job_id uuid, p_refund boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype;
begin
  select * into v_job from jobs where id = p_job_id for update;
  perform private.cancel_deposit(v_job.id, p_refund);
  if v_job.credits_redeemed > 0 then
    update profiles set clean_credits = clean_credits + v_job.credits_redeemed where id = v_job.customer_id;
  end if;
  update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason, auto_approve_at = null
  where id = v_job.id;
  return jsonb_build_object('refunded', p_refund, 'deposit', v_job.deposit_amount);
end $$;

-- Whatever cancels a job also cancels the charges still waiting for it. A charge already
-- handed to Stripe (processing) is left alone: pay_complete_payment_task() refunds it if it
-- turns out to have succeeded. Not wrapped in an exception handler on purpose.
create function public.jobs_cancel_payment_tasks() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update payments set status = 'cancelled', updated_at = now()
  where status in ('pending', 'failed')
    and id in (select payment_id from payment_tasks
               where job_id = new.id and kind in ('balance', 'deposit_visit') and status = 'queued');
  update payment_tasks set status = 'cancelled', updated_at = now()
  where job_id = new.id and kind in ('balance', 'deposit_visit') and status = 'queued';
  return null;
end $$;

create trigger jobs_cancel_payment_tasks after update on public.jobs
  for each row
  when (new.status = 'cancelled' and old.status is distinct from new.status)
  execute function public.jobs_cancel_payment_tasks();

-- ---------------------------------------------------------------------------
-- 8. Payment tasks: claim, complete, retry (service role only)
-- ---------------------------------------------------------------------------
create function public.pay_claim_payment_tasks(p_limit integer) returns setof jsonb
language plpgsql security definer set search_path = public as $$
declare t payment_tasks%rowtype; v_limit integer := least(greatest(coalesce(p_limit, 20), 0), 20);
begin
  perform private.park_unknown_tasks();
  perform private.trim_due_charges();
  for t in
    select * from payment_tasks
    where (status = 'queued' and next_attempt_at <= now())
       -- An attempt whose result never came back is taken again, as the same attempt — but
       -- only while Stripe still holds its idempotency key (see park_unknown_tasks).
       -- (A charge whose job is gone has nobody to charge: it only waits for its result.)
       or (status = 'processing' and claimed_at < now() - interval '10 minutes'
           and coalesce(attempt_started_at, claimed_at) > now() - interval '23 hours'
           and (job_id is not null or kind = 'refund'))
    order by next_attempt_at, id
    limit v_limit
    for update skip locked
  loop
    update payment_tasks set status = 'processing', claimed_at = now(), tries = tries + 1, updated_at = now(),
      attempt_started_at = case when t.status = 'queued' then now() else coalesce(attempt_started_at, claimed_at, now()) end
    where id = t.id;
    return next jsonb_build_object(
      'task_id', t.id, 'kind', t.kind, 'job_id', t.job_id, 'checkout_session_id', t.checkout_session_id,
      'customer_id', t.customer_id, 'amount_cents', private.cents(t.amount), 'currency', 'usd',
      'stripe_customer_id', (select customer_id from private.stripe_customers where user_id = t.customer_id),
      'payment_intent_id', case when t.kind = 'refund' then t.stripe_intent_id end,
      'attempt', t.attempts + 1,
      -- The same attempt always carries the same key, so a repeated request cannot charge twice.
      'idempotency_key', case when t.kind = 'refund' then 'refund:' || t.id::text
                              else 'task:' || t.id::text || ':' || (t.attempts + 1)::text end);
  end loop;
end $$;

-- Applies the outcome of one attempt. p_ok = true is applied unless the task is already done
-- (money that moved is always recorded); a failure is applied only to a processing task.
--   p_retryable = true  -> a definite decline of this attempt: again after 1 day, then 2 more
--                          days (day 3), then final.
--   p_retryable = false -> final now.
create function private.apply_task_result(
  p_task_id uuid, p_ok boolean, p_ref text, p_error text, p_retryable boolean
) returns void
language plpgsql security definer set search_path = public as $$
declare
  t payment_tasks%rowtype; j jobs%rowtype; v_job_id uuid; v_label text; v_final boolean; v_step integer;
  v_error text := left(coalesce(nullif(btrim(p_error), ''), 'The payment did not go through'), 300);
  v_refund uuid; v_payment uuid; v_excess numeric; r record;
begin
  select job_id into v_job_id from payment_tasks where id = p_task_id;
  if not found then raise exception 'Payment task not found'; end if;
  if p_ok is null then raise exception 'Missing payment result'; end if;
  if v_job_id is not null then
    select * into j from jobs where id = v_job_id for update; -- job before task, as everywhere
  end if;
  select * into t from payment_tasks where id = p_task_id for update;
  if t.status = 'done' then
    -- A second, different charge for a task that is already paid (an owner retried after an
    -- unknown outcome and both went through): never kept — it is refunded in full.
    if p_ok and t.kind <> 'refund' and coalesce(p_ref, '') <> ''
       and (exists (select 1 from payments where id = t.payment_id and stripe_payment_intent_id is distinct from p_ref)
            or (t.job_id is null and t.stripe_intent_id is distinct from p_ref))
       and not exists (select 1 from payments where stripe_payment_intent_id = p_ref)
       and not exists (select 1 from payment_tasks where kind = 'refund' and stripe_intent_id = p_ref) then
      perform private.queue_task(null, null, t.customer_id, 'refund', t.amount, p_ref);
    end if;
    return;
  end if;
  if j.id is not null then v_label := public.notify_job_label(j.booking_type, j.service_tier); end if;

  if p_ok then
    if coalesce(p_ref, '') = '' then raise exception 'Missing payment reference'; end if;
    if t.kind = 'refund' then
      update payments set status = 'refunded', stripe_refund_id = p_ref, failure_message = null,
        attempts = t.attempts + 1, updated_at = now()
      where id = t.payment_id;
      update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false, updated_at = now()
      where id = t.id;
      perform public.notify(t.customer_id, 'refund_issued', 'Your refund is on its way',
        format('We refunded %s to your card. It can take a few days to show on your statement.', private.money(t.amount)), t.job_id);
      return;
    end if;

    if t.job_id is null then
      -- The job (and usually the account) was deleted while this charge was with Stripe. The
      -- money is recorded on the task itself and goes straight back.
      update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false,
        stripe_intent_id = p_ref, updated_at = now()
      where id = t.id;
      if not exists (select 1 from payment_tasks where kind = 'refund' and stripe_intent_id = p_ref) then
        perform private.queue_task(null, null, t.customer_id, 'refund', t.amount, p_ref);
      end if;
      return;
    end if;
    update payments set status = 'succeeded', stripe_payment_intent_id = p_ref, failure_message = null,
      attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id;
    update payment_tasks set status = 'done', attempts = attempts + 1, last_error = null, outcome_unknown = false, updated_at = now()
    where id = t.id;
    if j.status = 'cancelled' or t.status = 'cancelled' then
      -- The clean was cancelled (or settled another way) while the charge was with Stripe:
      -- give it straight back.
      v_refund := private.queue_task(j.id, null, t.customer_id, 'refund', t.amount, p_ref);
      if v_refund is not null then
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (j.id, t.customer_id, -t.amount, 'refund', 'pending', private.card_label(t.customer_id))
        returning id into v_payment;
        update payment_tasks set payment_id = v_payment where id = v_refund;
      end if;
      return;
    end if;
    if t.kind = 'balance' then
      update jobs set balance_status = 'paid' where id = j.id;
    else
      update jobs set deposit_status = 'paid' where id = j.id;
    end if;
    perform public.notify(t.customer_id, 'payment_succeeded', 'Payment received',
      format('We charged %s to your card for %s. Thank you!', private.money(t.amount),
             case when t.kind = 'balance' then 'the balance of your ' || v_label
                  else 'the deposit on your upcoming ' || v_label end), j.id);
    -- A finished clean never keeps more than its price: whatever this charge took beyond it
    -- (a visit deposit collected after the price was approved below it) goes back.
    if j.status = 'completed' then
      v_excess := least(-private.job_owed(j.id), t.amount);
      if v_excess > 0 then
        v_refund := private.queue_task(j.id, null, t.customer_id, 'refund', v_excess, p_ref);
        if v_refund is null then
          -- the job already has a refund task: this one stands alone
          v_refund := private.queue_task(null, null, t.customer_id, 'refund', v_excess, p_ref);
        end if;
        if v_refund is not null then
          insert into payments (job_id, customer_id, amount, kind, status, method_label)
          values (j.id, t.customer_id, -v_excess, 'refund', 'pending', private.card_label(t.customer_id))
          returning id into v_payment;
          update payment_tasks set payment_id = v_payment where id = v_refund;
        end if;
      end if;
    end if;
    return;
  end if;

  if t.status <> 'processing' then return; end if;
  v_step := t.schedule_step + 1;
  if t.kind <> 'refund' and j.status = 'cancelled' then
    -- Nothing is owed on a cancelled clean: no retry, nobody is asked to pay.
    update payment_tasks set status = 'cancelled', attempts = attempts + 1, last_error = v_error, updated_at = now()
    where id = t.id;
    update payments set status = 'cancelled', failure_message = v_error, attempts = t.attempts + 1, updated_at = now()
    where id = t.payment_id and status <> 'succeeded';
    return;
  end if;
  if t.kind <> 'refund' and t.job_id is null then
    -- Its job is gone: nobody to charge again. It stays, failed, for the owner to write off.
    update payment_tasks set status = 'failed', attempts = attempts + 1, last_error = v_error, updated_at = now()
    where id = t.id;
    return;
  end if;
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

  if t.kind = 'refund' then
    -- The customer is not asked to do anything about a refund; the owner is.
    if v_final then
      for r in select id from profiles where role = 'owner' order by id loop
        perform public.notify(r.id, 'payment_failed', 'A refund could not be sent',
          format('The %s refund could not be sent automatically. Refund it from the Stripe dashboard.', private.money(t.amount)), t.job_id);
      end loop;
    end if;
    return;
  end if;
  if t.kind = 'balance' then
    update jobs set balance_status = 'failed' where id = j.id;
  else
    update jobs set deposit_status = 'failed' where id = j.id;
  end if;
  perform public.notify(t.customer_id, 'payment_failed', 'Your payment didn''t go through',
    format('We couldn''t charge %s for %s. Update your card in the app%s', private.money(t.amount),
           case when t.kind = 'balance' then 'the balance of your ' || v_label
                else 'the deposit on your upcoming ' || v_label end,
           case when v_final then '.' else ' and we''ll try again.' end), j.id);
  for r in select id from profiles where role = 'owner' order by id loop
    perform public.notify(r.id, 'payment_failed', 'A payment failed',
      format('A %s %s for a %s failed%s', private.money(t.amount),
             case when t.kind = 'balance' then 'balance' else 'visit deposit' end, v_label,
             case when v_final then ' for the last time. Retry it or mark it paid offline.'
                  else '. It will be retried automatically.' end), j.id);
  end loop;
  -- A plan visit nobody could be charged for does not go ahead (unless it already started).
  if v_final and t.kind = 'deposit_visit' and j.status in ('open', 'accepted') then
    update jobs set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Payment failed', auto_approve_at = null
    where id = j.id;
  end if;
end $$;

create function public.pay_complete_payment_task(
  p_task_id uuid, p_ok boolean, p_intent_or_refund_id text, p_error text, p_retryable boolean
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform private.apply_task_result(p_task_id, p_ok, p_intent_or_refund_id, p_error, p_retryable);
end $$;

-- Starts the retry schedule again for a failed (or waiting-to-retry) balance / visit deposit.
create function private.retry_job_payment(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; t payment_tasks%rowtype; n integer := 0;
begin
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if exists (select 1 from payment_tasks where job_id = j.id and outcome_unknown and status = 'failed') then
    raise exception 'The last charge may have gone through. It has to be checked in Stripe before it can be retried.';
  end if;
  for t in select * from payment_tasks
           where job_id = j.id and kind in ('balance', 'deposit_visit')
             and (status = 'failed' or (status = 'queued' and schedule_step > 0))
           order by id for update
  loop
    continue when j.status = 'cancelled';
    update payment_tasks set status = 'queued', schedule_step = 0, next_attempt_at = now(), updated_at = now()
    where id = t.id;
    update payments set status = 'pending', updated_at = now() where id = t.payment_id and status = 'failed';
    if t.kind = 'balance' then
      update jobs set balance_status = 'due' where id = j.id;
    else
      update jobs set deposit_status = 'due' where id = j.id;
    end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Nothing to retry'; end if;
  perform private.kick_payments_once();
end $$;

-- The customer's own retry (after updating the card): at most three per clean in 24 hours,
-- so a card that keeps failing is not hammered. The owner's retry is not limited.
create function public.pay_queue_balance_retry(p_user uuid, p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  perform 1 from jobs where id = p_job_id and customer_id = p_user for update;
  if p_user is null or not found then raise exception 'Not your job'; end if;
  select count(*) into n from payment_tasks t, unnest(t.customer_retries) as x(at)
  where t.job_id = p_job_id and x.at > now() - interval '24 hours';
  if n >= 3 then
    raise exception 'That''s the limit for today. Please contact BrightClean and we''ll sort it out.';
  end if;
  perform private.retry_job_payment(p_job_id);
  update payment_tasks set customer_retries = array_append(customer_retries, now())
  where id = (select id from payment_tasks
              where job_id = p_job_id and kind in ('balance', 'deposit_visit') and status = 'queued'
              order by updated_at desc, id limit 1);
end $$;

create function public.owner_retry_payment(p_job_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  perform private.retry_job_payment(p_job_id);
end $$;

-- The customer paid some other way (cash, cheque, a card taken by phone). Closes whatever is
-- still owed on the job and records it as a succeeded adjustment with the owner's note.
create function public.owner_mark_paid_offline(p_job_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare
  j jobs%rowtype; t payment_tasks%rowtype; n integer := 0; v_payment uuid;
  v_note text := nullif(left(btrim(coalesce(p_note, ''), E' \t\r\n'), 500), '');
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  if exists (select 1 from payment_tasks
             where job_id = j.id and kind in ('balance', 'deposit_visit') and status = 'processing') then
    raise exception 'A charge is in progress. Try again in a few minutes.';
  end if;
  for t in select * from payment_tasks
           where job_id = j.id and kind in ('balance', 'deposit_visit') and status in ('queued', 'failed')
           order by id for update
  loop
    update payment_tasks set status = 'cancelled', outcome_unknown = false, updated_at = now() where id = t.id;
    update payments set status = 'cancelled', updated_at = now() where id = t.payment_id and status <> 'succeeded';
    insert into payments (job_id, customer_id, amount, kind, status, method_label)
    values (j.id, j.customer_id, t.amount, 'adjustment', 'succeeded', 'Paid offline')
    returning id into v_payment;
    if v_note is not null then
      insert into payment_owner_notes (payment_id, note) values (v_payment, v_note);
    end if;
    if t.kind = 'balance' then
      update jobs set balance_status = 'paid' where id = j.id;
    else
      update jobs set deposit_status = 'paid' where id = j.id;
    end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Nothing is owed on this clean'; end if;
end $$;

-- The owner's own notes on a clean's payments (written by owner_mark_paid_offline).
create function public.owner_payment_notes(p_job_id uuid)
returns table (payment_id uuid, note text, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  return query
    select n.payment_id, n.note, n.created_at
    from payment_owner_notes n join payments p on p.id = n.payment_id
    where p.job_id = p_job_id
    order by n.created_at, n.payment_id;
end $$;

-- An unpaid amount whose clean (and usually whose customer) no longer exists can only be
-- written off: there is no job to mark paid and nobody to charge.
create function public.owner_write_off_payment(p_task_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  update payment_tasks set status = 'cancelled', outcome_unknown = false,
    last_error = left(coalesce(last_error || ' — ', '') || 'Written off', 300), updated_at = now()
  where id = p_task_id and job_id is null and kind in ('balance', 'deposit_visit') and status = 'failed';
  if not found then
    if exists (select 1 from payment_tasks where id = p_task_id and job_id is null and status = 'processing') then
      raise exception 'This charge is still with Stripe. It can be written off once its result is known.';
    end if;
    raise exception 'Nothing to write off';
  end if;
end $$;

-- A parked task (outcome unknown) moves again only on the owner's word, after looking in Stripe:
--   p_charged = true  -> Stripe shows the charge / refund: recorded with its Stripe id, done.
--   p_charged = false -> Stripe shows nothing: queued again as a new attempt (new idempotency key).
-- Should Stripe turn out to have charged after all, the second charge to be reported is
-- refunded automatically (apply_task_result).
create function public.owner_resolve_unknown_payment(p_job_id uuid, p_charged boolean, p_stripe_id text default null) returns void
language plpgsql security definer set search_path = public as $$
declare j jobs%rowtype; t payment_tasks%rowtype;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  if p_charged is null then raise exception 'Say whether Stripe shows the payment'; end if;
  select * into j from jobs where id = p_job_id for update;
  if j.id is null then raise exception 'Job not found'; end if;
  select * into t from payment_tasks
  where job_id = j.id and outcome_unknown and status = 'failed' order by id limit 1 for update;
  if t.id is null then raise exception 'Nothing to resolve on this clean'; end if;
  if p_charged then
    if coalesce(btrim(p_stripe_id), '') !~ '^(pi|re|pyr)_[A-Za-z0-9_]+$' then
      raise exception 'Enter the payment id from Stripe (it starts with pi_ or re_)';
    end if;
    perform private.apply_task_result(t.id, true, btrim(p_stripe_id), null, false);
    return;
  end if;
  update payment_tasks set status = 'queued', outcome_unknown = false, schedule_step = 0, next_attempt_at = now(),
    updated_at = now()
  where id = t.id;
  update payments set status = 'pending', failure_message = null, updated_at = now()
  where id = t.payment_id and status = 'failed';
  if j.status <> 'cancelled' then
    if t.kind = 'balance' then
      update jobs set balance_status = 'due' where id = j.id;
    elsif t.kind = 'deposit_visit' then
      update jobs set deposit_status = 'due' where id = j.id;
    end if;
  end if;
  perform private.kick_payments_once();
end $$;

-- ---------------------------------------------------------------------------
-- 9. Webhook helpers, cards and customers (service role only)
-- ---------------------------------------------------------------------------
create function public.pay_record_stripe_event(p_id text, p_type text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(p_id, '') = '' then raise exception 'Missing event id'; end if;
  insert into stripe_events (id, type) values (p_id, left(p_type, 100)) on conflict (id) do nothing;
  return found;
end $$;

create function public.pay_forget_stripe_event(p_id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from stripe_events where id = p_id;
end $$;

create function public.pay_payment_by_intent(p_intent_id text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare s checkout_sessions%rowtype; p payments%rowtype;
begin
  if coalesce(p_intent_id, '') = '' then return null; end if;
  select * into s from checkout_sessions where stripe_payment_intent_id = p_intent_id;
  if s.id is null then
    select * into s from checkout_sessions where superseded_intents @> array[p_intent_id] order by created_at limit 1;
  end if;
  if s.id is not null then
    return jsonb_build_object('type', 'checkout', 'request_id', s.id, 'user_id', s.customer_id, 'status', s.status,
      'job_id', s.job_id, 'deposit_cents', private.chargeable_cents(s.deposit),
      'superseded', s.stripe_payment_intent_id is distinct from p_intent_id);
  end if;
  select * into p from payments where stripe_payment_intent_id = p_intent_id;
  if p.id is null then return null; end if;
  return jsonb_build_object('type', 'payment', 'payment_id', p.id, 'job_id', p.job_id, 'customer_id', p.customer_id,
    'kind', p.kind, 'status', p.status, 'amount_cents', private.cents(p.amount),
    'task_id', (select id from payment_tasks where payment_id = p.id order by created_at desc limit 1));
end $$;

-- Webhook result for an intent already recorded on a balance / visit payment. Never turns a
-- succeeded payment into anything else; an unknown intent is ignored.
create function public.pay_mark_intent_result(p_intent_id text, p_ok boolean, p_error text) returns void
language plpgsql security definer set search_path = public as $$
declare p payments%rowtype; v_task uuid;
begin
  if coalesce(p_intent_id, '') = '' or p_ok is null then return; end if;
  select * into p from payments where stripe_payment_intent_id = p_intent_id;
  if p.id is null or p.kind not in ('balance', 'deposit') or p.status = 'succeeded' then return; end if;
  select id into v_task from payment_tasks
  where payment_id = p.id and kind in ('balance', 'deposit_visit') order by created_at desc limit 1;
  if v_task is null then return; end if;
  perform private.apply_task_result(v_task, p_ok, p_intent_id, p_error, true);
end $$;

create function public.pay_customer(p_user uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('user_id', p.id, 'email', u.email, 'full_name', p.full_name, 'role', p.role,
           'stripe_customer_id', c.customer_id, 'card_brand', p.card_brand, 'card_last4', p.card_last4,
           'card_consent_at', p.card_consent_at, 'payments_mode', a.payments_mode, 'live', a.live)
  from profiles p
  left join auth.users u on u.id = p.id
  left join private.stripe_customers c on c.user_id = p.id
  cross join app_settings a
  where p.id = p_user and a.id = 1;
$$;

-- First writer wins; always returns the id that is stored.
create function public.pay_set_customer(p_user uuid, p_stripe_customer_id text) returns text
language plpgsql security definer set search_path = public as $$
declare v_id text;
begin
  if coalesce(p_stripe_customer_id, '') = '' then raise exception 'Missing payment reference'; end if;
  if not exists (select 1 from profiles where id = p_user) then raise exception 'Account not found'; end if;
  insert into private.stripe_customers (user_id, customer_id) values (p_user, p_stripe_customer_id)
  on conflict (user_id) do nothing;
  select customer_id into v_id from private.stripe_customers where user_id = p_user;
  return v_id;
end $$;

create function public.pay_set_card(p_user uuid, p_brand text, p_last4 text, p_consent boolean default false) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_last4 is null or p_last4 !~ '^[0-9]{4}$' then raise exception 'Invalid card details'; end if;
  update profiles set card_brand = coalesce(private.clean_brand(p_brand), 'card'), card_last4 = p_last4,
    card_consent_at = case when p_consent is true then now() else card_consent_at end
  where id = p_user;
  if not found then raise exception 'Account not found'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 10. Recurring visits
-- ---------------------------------------------------------------------------
-- Unchanged from 20261130000017 in simulated mode. In stripe mode a visit is only scheduled
-- for a customer who has a card on file and agreed to later charges; everybody else is told
-- once (card_needed) and skipped. The deposit is charged by a deposit_visit task.
create or replace function public.generate_recurring_visits() returns integer
language plpgsql security definer set search_path = public as $$
declare
  tz constant text := 'America/Detroit';
  v_today date := (now() at time zone tz)::date;
  v_stripe boolean := private.payments_mode() = 'stripe';
  c record; me profiles%rowtype; b jobs%rowtype; q jsonb;
  v_cadence integer; v_last date; v_date date; v_start timestamp; w timestamptz; e timestamptz;
  v_job uuid; v_task uuid; v_payment uuid; n integer := 0;
  v_address text; v_lat double precision; v_lng double precision;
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
      -- Card mode: where the visit is — and so its travel fee and whether it is in the service
      -- area — comes from the baseline clean (the address confirmed by the server at that
      -- checkout), never from the profile: profiles.address / lat / lng are the customer's to
      -- edit. Simulated mode keeps reading the profile, exactly as before this migration.
      if v_stripe then
        v_address := b.address; v_lat := b.lat; v_lng := b.lng;
      else
        v_address := me.address; v_lat := me.lat; v_lng := me.lng;
      end if;
      continue when v_lat is null or v_lng is null or coalesce(btrim(v_address), '') = '';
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
             'light', v_lat, v_lng, null, me.subscription_plan);
      continue when (q ->> 'serviceable')::boolean is not true;

      -- The card itself is the Stripe customer's default payment method; a wallet payment
      -- leaves no brand / last four here, so those are not required.
      if v_stripe and (me.card_consent_at is null
                       or not exists (select 1 from private.stripe_customers where user_id = me.id)) then
        if not exists (select 1 from notifications where user_id = me.id and kind = 'card_needed') then
          perform public.notify(me.id, 'card_needed', 'Add a card for your regular cleans',
            'Your next visit is due, but we need a card on file to schedule it. Add one in the app under your account.', null);
        end if;
        continue;
      end if;

      insert into jobs (customer_id, booking_type, service_tier, scheduled_window, scheduled_end,
        estimated_price, estimated_duration_mins, crew_payout, credits_redeemed, address, lat, lng,
        hub_id, distance_miles, clean_subtotal, travel_fee, travel_fee_cleaner, rush, rush_fee, deposit_amount,
        sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, auto_generated,
        payments_mode, deposit_status)
      values (me.id, 'subscription_maintenance', q ->> 'tier', w, e,
        (q ->> 'total')::numeric, round((q ->> 'labor_hours')::numeric * 60), (q ->> 'crew_payout')::numeric, 0,
        v_address, v_lat, v_lng,
        nullif(q ->> 'hub_id', '')::uuid, (q ->> 'distance_miles')::numeric, (q ->> 'clean_subtotal')::numeric,
        (q ->> 'travel_fee')::numeric, (q ->> 'travel_fee_cleaner')::numeric, (q ->> 'rush')::boolean, (q ->> 'rush_fee')::numeric,
        (q ->> 'deposit')::numeric,
        coalesce(me.home_sqft, b.sqft), coalesce(me.home_bedrooms, b.bedrooms), coalesce(me.home_bathrooms, b.bathrooms),
        coalesce(nullif(me.home_flooring, '{}'), b.flooring, '{}'), 'light',
        (q ->> 'labor_hours')::numeric, me.subscription_plan, q, true,
        case when v_stripe then 'stripe' else 'simulated' end,
        case when not v_stripe then null when private.chargeable_cents((q ->> 'deposit')::numeric) > 0 then 'due' else 'paid' end)
      returning id into v_job;

      -- Photo values are references already stored on the baseline job; they are copied as is
      -- and stay viewable through can_view_photo() because this job now references them.
      insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_photo_url)
      select v_job, r.room_name, r.sort_order, r.room_type, public.room_checkpoints(r.room_type, 'standard'),
             coalesce(r.crew_after_photo_url, r.customer_photo_url)
      from job_rooms r where r.job_id = b.id order by r.sort_order, r.id;

      if not v_stripe then
        insert into payments (job_id, customer_id, amount, kind)
        values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit');
      elsif (q ->> 'deposit')::numeric > 0 and private.chargeable_cents((q ->> 'deposit')::numeric) = 0 then
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit', 'cancelled', 'Waived (under $0.50)');
      elsif (q ->> 'deposit')::numeric > 0 then
        v_task := private.queue_task(v_job, null, me.id, 'deposit_visit', (q ->> 'deposit')::numeric, null);
        insert into payments (job_id, customer_id, amount, kind, status, method_label)
        values (v_job, me.id, (q ->> 'deposit')::numeric, 'deposit', 'pending', private.card_label(me.id))
        returning id into v_payment;
        update payment_tasks set payment_id = v_payment where id = v_task;
      end if;
      n := n + 1;
    exception when others then
      -- One customer's bad data must not stop everybody else's visits.
      raise warning 'clearsweep: recurring visit for % skipped (%)', c.id, sqlerrm;
    end;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- 11. Owner overview: money that actually arrived, and what is still owed
-- ---------------------------------------------------------------------------
-- Every key from 20261127000008 is unchanged. Added: `collected` (succeeded deposits, balances
-- and offline payments, less refunds), `unpaid_balances` and the `unpaid` list behind it.
alter function public.owner_overview() rename to owner_overview_base;
revoke execute on function public.owner_overview_base() from public, anon, authenticated;

create function public.owner_overview() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  res := public.owner_overview_base();
  return res || jsonb_build_object(
    'payments_mode', private.payments_mode(),
    -- In a live database only card-mode jobs are real money; the demo counts its simulated rows.
    'collected', (select coalesce(sum(p.amount), 0) from payments p join jobs j on j.id = p.job_id
                  where ((p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund'))
                         or (p.status = 'refunded' and p.kind = 'refund'))
                    and (j.payments_mode = 'stripe' or not (select live from app_settings where id = 1))),
    -- Unpaid amounts whose clean was deleted (account deletion): write-off only.
    'unpaid_detached', (select coalesce(jsonb_agg(jsonb_build_object(
                          'task_id', t.id, 'kind', t.kind, 'amount', t.amount, 'status', t.status,
                          'can_write_off', t.status = 'failed', 'outcome_unknown', t.outcome_unknown, 'last_error', t.last_error, 'created_at', t.created_at)
                          order by t.created_at, t.id), '[]'::jsonb)
                        from payment_tasks t
                        where t.job_id is null and t.kind in ('balance', 'deposit_visit') and t.status in ('processing', 'failed')),
    -- Late cancellations / no-shows on plan visits whose deposit had not been collected yet:
    -- nothing was kept. Listed for 60 days so the owner can decide what to do.
    'uncollected_forfeits', (select coalesce(jsonb_agg(jsonb_build_object(
                               'job_id', p.job_id, 'customer_id', p.customer_id, 'amount', p.amount,
                               'cancelled_at', j.cancelled_at, 'cancel_reason', j.cancel_reason)
                               order by p.created_at, p.id), '[]'::jsonb)
                             from payments p join jobs j on j.id = p.job_id
                             where p.kind = 'forfeit' and p.status = 'cancelled' and j.payments_mode = 'stripe'
                               and p.created_at > now() - interval '60 days'),
    'unpaid_balances', (select coalesce(sum(t.amount), 0) from payment_tasks t join jobs j on j.id = t.job_id
                        where t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed')
                          and j.status <> 'cancelled'),
    'unpaid', (select coalesce(jsonb_agg(jsonb_build_object(
                        'job_id', t.job_id, 'customer_id', t.customer_id, 'kind', t.kind, 'amount', t.amount,
                        'status', case when t.outcome_unknown then 'checking'
                                       when t.status = 'failed' or t.schedule_step > 0 then 'failed' else 'due' end,
                        'attempts', t.attempts, 'outcome_unknown', t.outcome_unknown,
                        'next_attempt_at', case when t.status = 'queued' then t.next_attempt_at end,
                        'last_error', t.last_error) order by t.created_at, t.id), '[]'::jsonb)
               from payment_tasks t join jobs j on j.id = t.job_id
               where t.kind in ('balance', 'deposit_visit') and t.status in ('queued', 'processing', 'failed')
                 and j.status <> 'cancelled'));
end $$;

-- ---------------------------------------------------------------------------
-- 12. Demo reset, go-live, schedule
-- ---------------------------------------------------------------------------
-- Both keep their bodies (20261130000017 / 20261130000018) under a *_base name and gain the
-- payment clean-up. The demo is always simulated: stripe mode needs a live database, and
-- reset_demo() refuses to run in one.
alter function public.reset_demo() rename to reset_demo_base;
revoke execute on function public.reset_demo_base() from public, anon, authenticated;

create function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  demo_ids constant uuid[] := array[
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777']::uuid[];
begin
  -- Before the jobs go, so nothing of the demo's is "kept as owed" by release_job_money().
  -- (If the caller is not allowed, reset_demo_base() raises and this is rolled back with it.)
  delete from payment_tasks where customer_id = any (demo_ids);
  perform public.reset_demo_base(); -- refuses unless demo account + not live
  delete from payment_tasks where customer_id = any (demo_ids);
  delete from checkout_sessions where customer_id = any (demo_ids);
  delete from private.stripe_customers where user_id = any (demo_ids);
  update profiles set card_brand = null, card_last4 = null, card_consent_at = null
  where id = any (demo_ids) and (card_brand is not null or card_last4 is not null or card_consent_at is not null);
end $$;

alter function public.go_live(text) rename to go_live_base;
revoke execute on function public.go_live_base(text) from public, anon, authenticated;

-- Nothing from the demo era reaches Stripe: sessions, tasks, webhook ids, customers and cards
-- recorded before the switch are removed, and payments stay simulated until
-- private.set_payments_mode('stripe') is run. Running go_live() again on a live database
-- removes nothing.
create function public.go_live(p_owner_email text) returns void
language plpgsql security definer set search_path = public as $$
declare v_was_live boolean;
begin
  perform pg_advisory_xact_lock(784121); -- the lock go_live_base() takes
  select live into v_was_live from app_settings where id = 1;
  perform public.go_live_base(p_owner_email);
  if v_was_live is not true then
    delete from payment_tasks where true;
    delete from checkout_sessions where true;
    delete from stripe_events where true;
    delete from private.stripe_customers where true;
    update profiles set card_brand = null, card_last4 = null, card_consent_at = null
    where card_brand is not null or card_last4 is not null or card_consent_at is not null;
  end if;
end $$;

-- SQL editor only. Stripe's test mode and live mode are separate worlds: a customer id, a saved
-- card or a PaymentIntent made with test keys does not exist for the live keys. Run this
-- after the last test and before the live keys go in. It forgets every stored Stripe customer
-- id, card brand / last four / consent, and every checkout session that is not booked.
-- If card payments are recorded that still matter (a succeeded or pending Stripe payment that
-- was not refunded, or a payment task still waiting), it refuses unless called with
-- 'CLEAR TEST DATA' — and then also cancels those waiting tasks, because the intents they
-- point at cannot be charged or refunded with the new keys.
create function private.clear_stripe_state(p_confirm text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_payments integer; v_tasks integer; v_paid integer; n_customers integer; n_cards integer; n_sessions integer; n_cancelled integer := 0;
begin
  perform pg_advisory_xact_lock(784121);
  select count(*) into v_payments from payments p
  where p.stripe_payment_intent_id is not null and p.status in ('succeeded', 'pending')
    and not exists (select 1 from payments r where r.job_id = p.job_id and r.kind = 'refund' and r.status = 'refunded');
  select count(*) into v_tasks from payment_tasks where status in ('queued', 'processing', 'failed');
  -- A checkout that was paid and not booked yet holds a customer's money too.
  select count(*) into v_paid from checkout_sessions where status = 'paid';
  if (v_payments > 0 or v_tasks > 0 or v_paid > 0) and p_confirm is distinct from 'CLEAR TEST DATA' then
    raise exception 'There are % card payment(s), % waiting payment task(s) and % paid checkout(s) not yet booked on record. If they are all test-mode data, run private.clear_stripe_state(''CLEAR TEST DATA'').', v_payments, v_tasks, v_paid;
  end if;
  if v_tasks > 0 then
    update payments set status = 'cancelled', failure_message = 'Cleared with test-mode data', updated_at = now()
    where status in ('pending', 'failed')
      and id in (select payment_id from payment_tasks where status in ('queued', 'processing', 'failed'));
    update payment_tasks set status = 'cancelled', outcome_unknown = false, last_error = 'Cleared with test-mode data', updated_at = now()
    where status in ('queued', 'processing', 'failed');
    get diagnostics n_cancelled = row_count;
    update jobs set balance_status = case when balance_status in ('due', 'failed', 'checking') then null else balance_status end,
                    deposit_status = case when deposit_status in ('due', 'failed', 'checking') then null else deposit_status end
    where balance_status in ('due', 'failed', 'checking') or deposit_status in ('due', 'failed', 'checking');
  end if;
  delete from private.stripe_customers where true;
  get diagnostics n_customers = row_count;
  update profiles set card_brand = null, card_last4 = null, card_consent_at = null
  where card_brand is not null or card_last4 is not null or card_consent_at is not null;
  get diagnostics n_cards = row_count;
  delete from checkout_sessions where status <> 'booked';
  get diagnostics n_sessions = row_count;
  delete from stripe_events where true;
  return jsonb_build_object('stripe_customers', n_customers, 'cards', n_cards, 'checkout_sessions', n_sessions,
                            'tasks_cancelled', n_cancelled);
end $$;

do $$
begin
  if to_regclass('cron.job') is not null and to_regprocedure('cron.unschedule(bigint)') is not null then
    execute 'select cron.unschedule(jobid) from cron.job where jobname = $1' using 'clearsweep-payments-flush';
  end if;
end $$;
select cron.schedule('clearsweep-payments-flush', '*/5 * * * *', 'select private.flush_payments()');

-- ---------------------------------------------------------------------------
-- 13. Function privileges
-- ---------------------------------------------------------------------------
-- Functions in public were created closed (default privileges + clearsweep_lock_new_function).
-- Schema private has neither, so close it explicitly.
revoke all on all functions in schema private from public, anon, authenticated;

-- The app (signed-in users):
grant execute on function public.confirm_clean(uuid, numeric, numeric, numeric, text, text, text, double precision, double precision, integer, integer, numeric, text[], text, timestamptz, timestamptz, text, jsonb, text, text) to authenticated;
grant execute on function public.owner_overview() to authenticated;
grant execute on function public.reset_demo() to authenticated; -- refuses unless demo account + not live
grant execute on function public.owner_retry_payment(uuid) to authenticated;
grant execute on function public.owner_mark_paid_offline(uuid, text) to authenticated;
grant execute on function public.owner_resolve_unknown_payment(uuid, boolean, text) to authenticated;
grant execute on function public.owner_write_off_payment(uuid) to authenticated;
grant execute on function public.owner_payment_notes(uuid) to authenticated;
grant execute on function public.crew_can_view_payments(uuid) to authenticated; -- payments policy runs as the caller

-- The server routes (service role only; never anon or authenticated):
revoke execute on function
  public.pay_prepare_checkout(uuid, uuid, jsonb),
  public.pay_checkout(uuid, uuid),
  public.pay_attach_checkout_intent(uuid, uuid, text, text),
  public.pay_mark_checkout_paid(uuid, text, integer, text, text),
  public.pay_finalize_checkout(uuid, text, integer, text, text),
  public.pay_claim_payment_tasks(integer),
  public.pay_complete_payment_task(uuid, boolean, text, text, boolean),
  public.pay_queue_balance_retry(uuid, uuid),
  public.pay_record_stripe_event(text, text),
  public.pay_forget_stripe_event(text),
  public.pay_payment_by_intent(text),
  public.pay_mark_intent_result(text, boolean, text),
  public.pay_customer(uuid),
  public.pay_set_customer(uuid, text),
  public.pay_set_card(uuid, text, text, boolean)
  from public, anon, authenticated;
grant execute on function
  public.pay_prepare_checkout(uuid, uuid, jsonb),
  public.pay_checkout(uuid, uuid),
  public.pay_attach_checkout_intent(uuid, uuid, text, text),
  public.pay_mark_checkout_paid(uuid, text, integer, text, text),
  public.pay_finalize_checkout(uuid, text, integer, text, text),
  public.pay_claim_payment_tasks(integer),
  public.pay_complete_payment_task(uuid, boolean, text, text, boolean),
  public.pay_queue_balance_retry(uuid, uuid),
  public.pay_record_stripe_event(text, text),
  public.pay_forget_stripe_event(text),
  public.pay_payment_by_intent(text),
  public.pay_mark_intent_result(text, boolean, text),
  public.pay_customer(uuid),
  public.pay_set_customer(uuid, text),
  public.pay_set_card(uuid, text, text, boolean)
  to service_role;
-- No API role: confirm_clean_checked, owner_overview_base, reset_demo_base, go_live_base,
-- jobs_cancel_payment_tasks, jobs_release_money, profiles_release_money, everything in `private` (set_payments_mode, set_payments_config, …).
