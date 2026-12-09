-- 1.8.0: hold up at scale (audit fixes 6-8).
--   1. owner_overview: the demand map sends cleans from the last 12 months, not every clean ever
--      (at 600 cleans it was already 53 KB, re-sent on every job change).
--   2. Photo retention: photos of cleans that finished (completed or cancelled) more than
--      app_settings.photo_keep_days ago (default 180) are deleted, and so are uploads that no clean
--      uses a week after upload (abandoned bookings). Supabase Storage files can only be removed through
--      the Storage API, so the database lists what is due and the app's /api/photos/cleanup route
--      deletes the files and then tells the database to forget them. A weekly cron job asks for it.

-- ---------------------------------------------------------------------------
-- 1. Demand map: last 12 months only. Everything else is copied unchanged from migration 8.
-- ---------------------------------------------------------------------------
create or replace function public.owner_overview_base() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb;
begin
  if not public.is_owner() then raise exception 'Owners only'; end if;
  select jsonb_build_object(
    'by_status', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from jobs group by status) s),
    'revenue_completed', (select coalesce(sum(estimated_price), 0) from jobs where status = 'completed'),
    'cleaner_payouts', (select coalesce(sum(crew_payout), 0) from jobs where status = 'completed'),
    'travel_fees', (select coalesce(sum(travel_fee), 0) from jobs where status <> 'cancelled'),
    'deposits_held', (select coalesce(sum(deposit_amount), 0) from jobs where status in ('open','accepted','in_progress','scope_adjustment_pending','pending_review','touch_up')),
    'pipeline_value', (select coalesce(sum(estimated_price), 0) from jobs where status not in ('completed','cancelled')),
    'subscribers', (select count(*) from profiles where subscription_status = 'active'),
    'new_clients_pending_baseline', (select count(*) from jobs where booking_type = 'baseline_deep' and status not in ('completed','cancelled')),
    'avg_distance_miles', (select round(avg(distance_miles), 1) from jobs where distance_miles is not null),
    'outside_free_radius', (select count(*) from jobs where travel_fee > 0),
    'demand', (select coalesce(jsonb_agg(jsonb_build_object('lat', lat, 'lng', lng, 'value', estimated_price, 'status', status, 'distance', distance_miles)), '[]')
               from jobs where lat is not null and status <> 'cancelled'
                 and (status <> 'completed' or coalesce(completed_at, scheduled_window, created_at) > now() - interval '365 days'))
  ) into res;
  return res;
end $$;
revoke all on function public.owner_overview_base() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Photo retention
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column if not exists photo_keep_days integer not null default 180
    check (photo_keep_days between 30 and 3650);
comment on column public.app_settings.photo_keep_days is
  'Days after a clean finishes (completed or cancelled) before its photos are deleted. Change in the SQL editor.';

-- What is due for deletion: storage paths in the job-photos bucket. Service role only.
create or replace function public.photo_cleanup_batch(p_limit integer default 200) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_keep integer := coalesce((select photo_keep_days from app_settings where id = 1), 180);
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 1000);
  v_old text[]; v_orphans text[];
begin
  -- Photos of cleans that finished long enough ago.
  with finished as (
    select id from jobs
    where status in ('completed', 'cancelled')
      and coalesce(completed_at, cancelled_at, updated_at) < now() - make_interval(days => v_keep)
  ), refs as (
    select p.url r from job_photos p join finished f on f.id = p.job_id
    union select r.customer_photo_url from job_rooms r join finished f on f.id = r.job_id
    union select r.crew_before_photo_url from job_rooms r join finished f on f.id = r.job_id
    union select r.crew_after_photo_url from job_rooms r join finished f on f.id = r.job_id
  )
  select coalesce(array_agg(substr(r, length('sb://job-photos/') + 1)), '{}') into v_old
  from (select r from refs where r like 'sb://job-photos/%' limit v_limit) x;

  -- Uploads nothing points to a week later (a booking abandoned after its photos went up).
  with used as (
    select url r from job_photos
    union select customer_photo_url from job_rooms
    union select crew_before_photo_url from job_rooms
    union select crew_after_photo_url from job_rooms
  )
  select coalesce(array_agg(o.name), '{}') into v_orphans
  from (select name from storage.objects o
        where o.bucket_id = 'job-photos' and o.created_at < now() - interval '7 days'
          and not exists (select 1 from used u where u.r = 'sb://job-photos/' || o.name)
        limit greatest(v_limit - coalesce(array_length(v_old, 1), 0), 0)) o;

  return jsonb_build_object('paths', to_jsonb(v_old || v_orphans), 'keep_days', v_keep);
end $$;
revoke all on function public.photo_cleanup_batch(integer) from public, anon, authenticated;
grant execute on function public.photo_cleanup_batch(integer) to service_role;

-- After the files are gone: drop the references, so screens show "no photo" instead of a broken one.
create or replace function public.photo_cleanup_forget(p_paths text[]) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_refs text[]; n1 integer; n2 integer;
begin
  select coalesce(array_agg('sb://job-photos/' || p), '{}') into v_refs from unnest(coalesce(p_paths, '{}')) p;
  delete from job_photos where url = any(v_refs);
  get diagnostics n1 = row_count;
  update job_rooms set
    customer_photo_url = case when customer_photo_url = any(v_refs) then null else customer_photo_url end,
    crew_before_photo_url = case when crew_before_photo_url = any(v_refs) then null else crew_before_photo_url end,
    crew_after_photo_url = case when crew_after_photo_url = any(v_refs) then null else crew_after_photo_url end
  where customer_photo_url = any(v_refs) or crew_before_photo_url = any(v_refs) or crew_after_photo_url = any(v_refs);
  get diagnostics n2 = row_count;
  return n1 + n2;
end $$;
revoke all on function public.photo_cleanup_forget(text[]) from public, anon, authenticated;
grant execute on function public.photo_cleanup_forget(text[]) to service_role;

-- Ask the app to run the cleanup, on the same address and secret as notification delivery.
create or replace function private.kick_photo_cleanup() returns boolean
language plpgsql security definer set search_path = '' as $$
declare cfg private.notify_config%rowtype; v_url text;
begin
  select * into cfg from private.notify_config where id = 1;
  if cfg.dispatch_url is null or cfg.secret is null or to_regnamespace('net') is null
     or cfg.dispatch_url not like '%/api/notify/dispatch' then
    return false;
  end if;
  v_url := left(cfg.dispatch_url, length(cfg.dispatch_url) - length('/api/notify/dispatch')) || '/api/photos/cleanup';
  execute 'select net.http_post(url := $1, headers := $2, body := $3, timeout_milliseconds := 60000)'
    using v_url, jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', cfg.secret), '{}'::jsonb;
  return true;
exception when others then
  raise warning 'clearsweep: photo cleanup hand-off failed (%)', sqlerrm;
  return false;
end $$;
revoke all on function private.kick_photo_cleanup() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and not exists (select 1 from cron.job where jobname = 'clearsweep-photo-cleanup') then
    perform cron.schedule('clearsweep-photo-cleanup', '30 7 * * 0', 'select private.kick_photo_cleanup()');
  end if;
end $$;
