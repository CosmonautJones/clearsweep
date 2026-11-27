-- ClearSweep v0.1.0 — demo users (password clearsweep-demo), reset_demo() and initial seed

do $$
declare
  u record;
begin
  for u in
    select * from (values
      ('11111111-1111-4111-8111-111111111111'::uuid, 'customer@clearsweep.demo', 'customer', 'Alex Rivera'),
      ('22222222-2222-4222-8222-222222222222'::uuid, 'crew@clearsweep.demo', 'crew', 'Jordan Lee · Sparkle Squad'),
      ('33333333-3333-4333-8333-333333333333'::uuid, 'maria@clearsweep.demo', 'customer', 'Maria Chen'),
      ('44444444-4444-4444-8444-444444444444'::uuid, 'dev@clearsweep.demo', 'customer', 'Dev Patel')
    ) as t(id, email, role, full_name)
  loop
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, email_change, email_change_token_new, recovery_token)
    values ('00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated', u.email,
      extensions.crypt('clearsweep-demo', extensions.gen_salt('bf')), now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('role', u.role, 'full_name', u.full_name),
      now(), now(), '', '', '', '')
    on conflict (id) do nothing;

    insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), u.id, u.id::text,
      jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
      'email', now(), now(), now())
    on conflict do nothing;
  end loop;
end $$;

create or replace function public.reset_demo() returns void
language plpgsql security definer set search_path = public as $$
declare
  c_alex uuid := '11111111-1111-4111-8111-111111111111';
  c_crew uuid := '22222222-2222-4222-8222-222222222222';
  c_maria uuid := '33333333-3333-4333-8333-333333333333';
  c_dev uuid := '44444444-4444-4444-8444-444444444444';
  j_base uuid := gen_random_uuid();
  j_active uuid := gen_random_uuid();
  j_open1 uuid := gen_random_uuid();
  j_open2 uuid := gen_random_uuid();
  p text := '/demo/rooms/';
begin
  update profiles set baseline_job_id = null;
  delete from jobs where true;

  update profiles set full_name = 'Alex Rivera', address = '215 N Huron St, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    clean_credits = 2, subscription_status = 'active' where id = c_alex;
  update profiles set full_name = 'Jordan Lee · Sparkle Squad', address = 'Depot Town, Ypsilanti, MI', lat = 42.2462, lng = -83.6066,
    crew_radius_miles = 25 where id = c_crew;
  update profiles set full_name = 'Maria Chen', address = '1020 Packard St, Ann Arbor, MI', lat = 42.2689, lng = -83.7362,
    clean_credits = 1 where id = c_maria;
  update profiles set full_name = 'Dev Patel', address = '512 Washtenaw Ave, Ypsilanti, MI', lat = 42.2508, lng = -83.6301 where id = c_dev;

  -- 1) Alex's completed baseline Deep Clean (3 weeks ago)
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng,
    accepted_at, started_at, completed_at, created_at)
  values (j_base, c_alex, c_crew, 'completed', 'subscription_deep_baseline', 'deep',
    now() - interval '21 days', now() - interval '21 days' + interval '4 hours',
    300, 260, 225, 'Two-story house. Kitchen + living room open plan downstairs, bedroom and main bath upstairs.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143,
    now() - interval '23 days', now() - interval '21 days', now() - interval '21 days' + interval '4 hours', now() - interval '24 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_base, 'Kitchen', 0, 'Grease on the range hood and backsplash. Inside of microwave too.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_base, 'Main Bath', 1, 'Soap scum on the tub glass, grout needs scrubbing.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', p||'bathroom-clean.svg', true),
    (j_base, 'Living Room', 2, 'Dog hair on the couch and baseboards.', p||'living-dirty.svg', p||'living-dirty.svg', p||'living-clean.svg', true),
    (j_base, 'Bedroom', 3, 'Dust ceiling fan + under the bed.', p||'bedroom-dirty.svg', p||'bedroom-dirty.svg', p||'bedroom-clean.svg', true);
  insert into payments (job_id, customer_id, amount, kind, created_at) values
    (j_base, c_alex, 300, 'authorization', now() - interval '24 days'),
    (j_base, c_alex, 300, 'capture', now() - interval '21 days');
  update profiles set baseline_job_id = j_base where id = c_alex;

  -- 2) Alex's maintenance clean, in progress right now
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, accepted_at, started_at, created_at)
  values (j_active, c_alex, c_crew, 'in_progress', 'subscription_maintenance', 'standard',
    date_trunc('hour', now()) - interval '1 hour', date_trunc('hour', now()) + interval '2 hours',
    128, 150, 96, 'Same layout as baseline. Spare key in the lockbox, code 4417. Dog (Biscuit) will be in the backyard.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143,
    now() - interval '2 days', now() - interval '50 minutes', now() - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_active, 'Kitchen', 0, 'Counters + stovetop mainly. Dishes are done.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_active, 'Main Bath', 1, 'Tub and mirror.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', null, false),
    (j_active, 'Living Room', 2, 'Vacuum couch, the dog shed a lot this week.', p||'living-dirty.svg', null, null, false),
    (j_active, 'Bedroom', 3, 'Change sheets (clean set on the dresser).', p||'bedroom-dirty.svg', null, null, false);
  insert into payments (job_id, customer_id, amount, kind, created_at) values (j_active, c_alex, 128, 'authorization', now() - interval '3 days');
  insert into messages (job_id, sender_id, content, created_at) values
    (j_active, c_crew, 'Hi Alex! Jordan here, just arrived and got the key. Starting with the kitchen.', now() - interval '52 minutes'),
    (j_active, c_alex, 'Great, thank you! Biscuit is out back.', now() - interval '48 minutes'),
    (j_active, c_crew, 'Kitchen is done, moving on to the bathroom now.', now() - interval '12 minutes');

  -- 3) Two open jobs near the crew
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, created_at)
  values
    (j_open1, c_maria, 'open', 'pay_per_clean', 'deep',
      date_trunc('day', now()) + interval '1 day' + interval '10 hours', date_trunc('day', now()) + interval '1 day' + interval '13 hours',
      255, 210, 191.25, 'Second-floor apartment, buzzer #2B. Street parking on Packard.',
      '1020 Packard St, Ann Arbor, MI', 42.2689, -83.7362, now() - interval '2 hours'),
    (j_open2, c_dev, 'open', 'pay_per_clean', 'move_out',
      date_trunc('day', now()) + interval '2 days' + interval '9 hours', date_trunc('day', now()) + interval '2 days' + interval '14 hours',
      370, 300, 277.50, 'Move-out clean, unit is empty. Need the oven and fridge interiors done for the deposit check.',
      '512 Washtenaw Ave, Ypsilanti, MI', 42.2508, -83.6301, now() - interval '30 minutes');
  insert into job_rooms (job_id, room_name, sort_order, customer_note, customer_photo_url) values
    (j_open1, 'Kitchen', 0, 'Oven is pretty bad, sorry!', p||'kitchen-dirty.svg'),
    (j_open1, 'Bathroom', 1, 'Hard water stains on the faucet.', p||'bathroom-dirty.svg'),
    (j_open1, 'Living Room', 2, 'Hardwood floors, please no wet mop on the rug.', p||'living-dirty.svg'),
    (j_open2, 'Kitchen', 0, 'Fridge + oven interiors.', p||'kitchen-dirty.svg'),
    (j_open2, 'Bathroom', 1, 'Full scrub.', p||'bathroom-dirty.svg'),
    (j_open2, 'Bedroom 1', 2, 'Closet shelves + window tracks.', p||'bedroom-dirty.svg'),
    (j_open2, 'Bedroom 2', 3, 'Same as bedroom 1.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values
    (j_open1, c_maria, 255, 'authorization'),
    (j_open2, c_dev, 370, 'authorization');
end $$;

revoke execute on function public.reset_demo() from anon, public;
grant execute on function public.reset_demo() to authenticated;

select public.reset_demo();
