-- ClearSweep v0.2.1 — finalize_job: report plan_activated only when a baseline activates a plan
create or replace function public.finalize_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; pl subscription_plans%rowtype; v_balance numeric; v_credits int := 0; v_activated text;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.status <> 'pending_review' then raise exception 'Job is not awaiting review'; end if;
  v_balance := v_job.estimated_price - v_job.deposit_amount;
  update jobs set status = 'completed', completed_at = now(), approved_at = now(), auto_approve_at = null where id = p_job_id;
  if v_balance <> 0 then
    insert into payments (job_id, customer_id, amount, kind) values (p_job_id, v_job.customer_id, v_balance, 'balance');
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
revoke execute on function public.finalize_job(uuid) from public, anon, authenticated;
