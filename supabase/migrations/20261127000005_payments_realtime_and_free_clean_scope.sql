-- ClearSweep v0.1.0 — payments realtime + block scope changes on credit-redeemed cleans
alter publication supabase_realtime add table public.payments;

create or replace function public.request_scope_adjustment(
  p_job_id uuid, p_price numeric, p_mins integer, p_reason text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; v_id uuid;
begin
  select * into v_job from jobs where id = p_job_id for update;
  if v_job.crew_id is distinct from auth.uid() then raise exception 'Not your job'; end if;
  if v_job.credits_redeemed > 0 then raise exception 'Scope changes aren''t available on free (credit-redeemed) cleans'; end if;
  if v_job.status not in ('accepted', 'in_progress') then raise exception 'A scope change is already pending or the job is closed'; end if;
  if p_price is null or p_price <= 0 or p_mins is null or p_mins <= 0 or coalesce(trim(p_reason), '') = '' then
    raise exception 'Enter a price, time and reason';
  end if;
  insert into scope_adjustments (job_id, proposed_price, proposed_duration_mins, reason, prev_status)
  values (p_job_id, p_price, p_mins, p_reason, v_job.status) returning id into v_id;
  update jobs set status = 'scope_adjustment_pending' where id = p_job_id;
  return v_id;
end $$;
