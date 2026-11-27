-- ClearSweep v0.2.1 — flagged rooms lose their After photo so a touch-up needs a fresh shot before resubmitting
create or replace function public.review_job(p_job_id uuid, p_approve boolean, p_flags jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_job jobs%rowtype; f jsonb; n int := 0;
begin
  select * into v_job from jobs where id = p_job_id;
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
revoke execute on function public.review_job(uuid,boolean,jsonb) from anon, public;
grant execute on function public.review_job(uuid,boolean,jsonb) to authenticated;
