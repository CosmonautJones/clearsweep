-- 1.9.1 (migration 20261209000031): the owner overview's running totals. Run against a migrated,
-- disposable *demo* database with psql -v ON_ERROR_STOP=1. Rolls back.
--
-- Checks that the totals agree with a full recount (private.overview_totals_drift() = '{}') after
-- every kind of change: a new clean, status and money changes, an unrelated edit, payments that do
-- and don't count, a pending payment that succeeds, a refund, a payments-mode switch, a deleted
-- payment, and a deleted clean.
begin;

create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

create temp table t191_log (step text, drift jsonb);

do $$
declare
  owner uuid := (select id from profiles where role = 'owner' order by created_at limit 1);
  c uuid := (select id from profiles where role = 'customer' order by created_at limit 1);
  j uuid; j2 uuid; p2 uuid; p3 uuid; p4 uuid; o jsonb;
begin
  perform pg_temp.as_user(owner);
  insert into t191_log values ('0 as migrated', private.overview_totals_drift());

  insert into public.jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, lat, lng, estimated_price, clean_subtotal, crew_payout, deposit_amount, travel_fee, distance_miles, quote)
  values (c, 'open', 'baseline_deep', 'standard', now() + interval '3 days', now() + interval '3 days 3 hours',
    '1 Main St, Ypsilanti', 42.24, -83.61, 210.50, 200, 150, 100, 12.25, 14.3,
    jsonb_build_object('clean_subtotal', 200, 'rush_fee', 0, 'travel_fee_cleaner', 0, 'crew_payout', 150,
                       'cancel_free_hours', 48, 'lines', '[]'::jsonb))
  returning id into j;
  insert into t191_log values ('1 new clean', private.overview_totals_drift());

  update public.jobs set status = 'accepted', estimated_price = 230 where id = j;
  update public.jobs set address = '2 Main St, Ypsilanti' where id = j;  -- changes no total
  update public.jobs set distance_miles = null, travel_fee = 0 where id = j;
  insert into t191_log values ('2 clean changes', private.overview_totals_drift());

  insert into public.payments (job_id, customer_id, amount, kind, status) values (j, c, 100, 'deposit', 'succeeded');
  insert into public.payments (job_id, customer_id, amount, kind, status) values (j, c, 20, 'tip', 'succeeded');  -- not "collected"
  insert into public.payments (job_id, customer_id, amount, kind, status) values (j, c, 130, 'balance', 'pending') returning id into p2;
  update public.payments set status = 'succeeded' where id = p2;
  insert into public.payments (job_id, customer_id, amount, kind, status) values (j, c, -30, 'refund', 'refunded') returning id into p3;
  insert into t191_log values ('3 payments', private.overview_totals_drift());

  update public.jobs set payments_mode = 'stripe' where id = j;
  insert into t191_log values ('4 payments mode switch', private.overview_totals_drift());

  -- A second clean in the other payments mode; a payment moves between them and changes kind and amount.
  insert into public.jobs (customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    address, lat, lng, estimated_price, clean_subtotal, crew_payout, deposit_amount, travel_fee, distance_miles, quote)
  values (c, 'open', 'one_time', 'standard', now() + interval '4 days', now() + interval '4 days 2 hours',
    '3 Main St, Ypsilanti', 42.25, -83.62, 120, 120, 90, 0, 0, null,
    jsonb_build_object('clean_subtotal', 120, 'rush_fee', 0, 'travel_fee_cleaner', 0, 'crew_payout', 90,
                       'cancel_free_hours', 48, 'lines', '[]'::jsonb))
  returning id into j2;
  update public.jobs set payments_mode = 'simulated' where id = j2 and payments_mode is distinct from 'simulated';
  insert into public.payments (job_id, customer_id, amount, kind, status) values (j2, c, 40, 'adjustment', 'succeeded') returning id into p4;
  update public.payments set job_id = j where id = p4;           -- moves to the card-mode clean
  update public.payments set amount = 55 where id = p4;          -- amount changes
  update public.payments set kind = 'tip' where id = p4;         -- stops counting
  update public.payments set kind = 'cancel_fee' where id = p4;  -- counts again
  update public.payments set status = 'refunded', kind = 'refund', amount = -55 where id = p4;  -- a refund that went out
  update public.payments set status = 'succeeded' where id = p2 and kind = 'balance';  -- no change to tracked columns
  insert into t191_log values ('4b payment moved and changed', private.overview_totals_drift());

  delete from public.payments where id = p3;
  update public.jobs set status = 'completed', completed_at = now() where id = j;
  update public.jobs set status = 'cancelled' where id = j;
  insert into t191_log values ('5 payment removed, clean completed, then cancelled', private.overview_totals_drift());

  -- Deleting a clean deletes its payments too (on delete cascade). This must go through.
  delete from public.jobs where id = j;
  if found is not true then raise exception 'the test clean was not deleted'; end if;
  insert into t191_log values ('6 clean and its payments deleted', private.overview_totals_drift());

  -- The overview's figures equal the pre-1.9.1 formulas, recounted the slow way.
  o := public.owner_overview();
  if (o ->> 'revenue_completed')::numeric <> (select coalesce(sum(estimated_price), 0) from jobs where status = 'completed')
     or (o ->> 'cleaner_payouts')::numeric <> (select coalesce(sum(crew_payout), 0) from jobs where status = 'completed')
     or (o ->> 'travel_fees')::numeric <> (select coalesce(sum(travel_fee), 0) from jobs where status <> 'cancelled')
     or (o ->> 'pipeline_value')::numeric <> (select coalesce(sum(estimated_price), 0) from jobs where status not in ('completed','cancelled'))
     or (o ->> 'deposits_held')::numeric <> (select coalesce(sum(deposit_amount), 0) from jobs
                                             where status in ('open','accepted','in_progress','scope_adjustment_pending','pending_review','touch_up'))
     or (o ->> 'new_clients_pending_baseline')::numeric <> (select count(*) from jobs where booking_type = 'baseline_deep' and status not in ('completed','cancelled'))
     or (o ->> 'outside_free_radius')::numeric <> (select count(*) from jobs where travel_fee > 0)
     or (o ->> 'avg_distance_miles')::numeric is distinct from (select round(avg(distance_miles), 1) from jobs where distance_miles is not null)
     or (o -> 'by_status') <> (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from jobs group by status) s)
     or (o ->> 'collected')::numeric <> (select coalesce(sum(p.amount), 0) from payments p join jobs jj on jj.id = p.job_id
                                         where ((p.status = 'succeeded' and p.kind in ('deposit', 'balance', 'adjustment', 'refund', 'cancel_fee'))
                                                or (p.status = 'refunded' and p.kind = 'refund'))
                                           and (jj.payments_mode = 'stripe' or not coalesce((select live from app_settings where id = 1), false)))
     or jsonb_array_length(o -> 'demand') <> (select count(*) from jobs where lat is not null and status <> 'cancelled'
                                                and (status <> 'completed' or coalesce(completed_at, scheduled_window, created_at) > now() - interval '365 days'))
  then raise exception 'overview differs from a recount: %', o - 'demand'; end if;

  -- Still owners only, and the totals tables are closed.
  perform pg_temp.as_user(c);
  begin
    perform public.owner_overview();
    raise exception 'a customer read the overview';
  exception when others then
    if sqlerrm not like '%Owners only%' then raise; end if;
  end;
  if has_table_privilege('authenticated', 'private.overview_job_totals', 'select')
     or has_table_privilege('authenticated', 'private.overview_payment_totals', 'select') then
    raise exception 'totals tables are readable by signed-in users';
  end if;

  if exists (select 1 from t191_log where drift <> '{}'::jsonb) then
    raise exception 'totals drifted: %', (select jsonb_agg(to_jsonb(l)) from t191_log l where drift <> '{}'::jsonb);
  end if;
  raise notice 'overview-totals: all % steps agree with a recount', (select count(*) from t191_log);
end $$;

rollback;
