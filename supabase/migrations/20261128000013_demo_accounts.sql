-- Create a first-time customer and limit interactive resets to seeded accounts.
do $$
declare u record;
begin
  for u in select * from (values
      ('77777777-7777-4777-8777-777777777777'::uuid, 'new@clearsweep.demo', 'customer', 'Sam Brooks')
    ) as t(id, email, role, full_name)
  loop
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, email_change, email_change_token_new, recovery_token)
    values ('00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated', u.email,
      extensions.crypt('clearsweep-demo', extensions.gen_salt('bf')), now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('role', u.role, 'full_name', u.full_name), now(), now(), '', '', '', '')
    on conflict (id) do nothing;
    insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), u.id, u.id::text,
      jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true), 'email', now(), now(), now())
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
  c_priya uuid := '55555555-5555-4555-8555-555555555555';
  c_owner uuid := '66666666-6666-4666-8666-666666666666';
  c_new uuid := '77777777-7777-4777-8777-777777777777';
  hub uuid := 'bbbbbbbb-0000-4000-8000-000000000001';
  j_base uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
  j_active uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  j_maria uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  j_dev uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  j_priya uuid := 'aaaaaaaa-0000-4000-8000-000000000005';
  p text := '/demo/rooms/';
  tz text := 'America/Detroit';
  today_local timestamp := date_trunc('day', now() at time zone 'America/Detroit');
  hour_local timestamp := date_trunc('hour', now() at time zone 'America/Detroit');
  q jsonb; w timestamptz; e timestamptz;
begin
  if auth.uid() is null or auth.uid() not in (c_alex, c_crew, c_maria, c_dev, c_priya, c_owner, c_new) then
    raise exception 'Demo account required';
  end if;
  perform pg_advisory_xact_lock(784121);
  delete from jobs where customer_id in (c_alex, c_maria, c_dev, c_priya, c_new);
  update profiles set address = null, lat = null, lng = null, home_sqft = null, home_bedrooms = null,
    home_bathrooms = null, home_flooring = '{}', baseline_job_id = null, subscription_plan = null,
    subscription_status = 'none', clean_credits = 0 where id = c_new;
  insert into hubs (id, name, operator, address, lat, lng, free_radius_miles, active)
  values (hub, 'Ypsilanti', 'BrightClean', '410 E Cross St, Ypsilanti, MI', 42.2459, -83.6087, null, true)
  on conflict (id) do update set name = excluded.name, operator = excluded.operator, address = excluded.address,
    lat = excluded.lat, lng = excluded.lng, free_radius_miles = excluded.free_radius_miles, active = true;

  update profiles set full_name = 'Alex Rivera', address = '215 N Huron St, Ypsilanti, MI', lat = 42.2437, lng = -83.6143,
    clean_credits = 2, subscription_status = 'active', subscription_plan = 'plus',
    home_sqft = 1400, home_bedrooms = 3, home_bathrooms = 2, home_flooring = '{hardwood,tile}' where id = c_alex;
  update profiles set full_name = 'Jordan Lee · Sparkle Squad', address = 'Depot Town, Ypsilanti, MI', lat = 42.2462, lng = -83.6066,
    crew_radius_miles = 25, online = true where id = c_crew;
  update profiles set full_name = 'Maria Chen', address = '1020 Packard St, Ann Arbor, MI', lat = 42.2689, lng = -83.7362,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 1100, home_bedrooms = 2, home_bathrooms = 1, home_flooring = '{carpet,tile}' where id = c_maria;
  update profiles set full_name = 'Dev Patel', address = '512 Washtenaw Ave, Ypsilanti, MI', lat = 42.2508, lng = -83.6301,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 1800, home_bedrooms = 4, home_bathrooms = 2.5, home_flooring = '{vinyl}' where id = c_dev;
  update profiles set full_name = 'Priya Shah', address = '118 W Main St, Brighton, MI', lat = 42.5295, lng = -83.7802,
    clean_credits = 0, subscription_status = 'none', subscription_plan = null, baseline_job_id = null,
    home_sqft = 2400, home_bedrooms = 4, home_bathrooms = 3, home_flooring = '{carpet,hardwood}' where id = c_priya;
  update profiles set full_name = 'BrightClean · Owner', role = 'owner', address = '410 E Cross St, Ypsilanti, MI',
    lat = 42.2459, lng = -83.6087 where id = c_owner;

  q := compute_quote('baseline_deep', 'deep', 1400, 3, 2, '{hardwood,tile}', 'moderate', 42.2437, -83.6143, null, 'plus');
  w := (today_local - interval '21 days' + interval '9 hours') at time zone tz; e := w + interval '5 hours';
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition,
    labor_hours, plan_id, quote, accepted_at, started_at, submitted_at, approved_at, completed_at, created_at)
  values (j_base, c_alex, c_crew, 'completed', 'baseline_deep', 'deep', w, e,
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Two-story house. Kitchen + living room open plan downstairs, bedroom and main bath upstairs.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143, hub, (q->>'distance_miles')::numeric,
    (q->>'clean_subtotal')::numeric, 0, 0, (q->>'deposit')::numeric, 1400, 3, 2, '{hardwood,tile}', 'moderate',
    (q->>'labor_hours')::numeric, 'plus', q, w - interval '2 days', w, e, e + interval '2 hours', e + interval '2 hours', w - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_base, 'Kitchen', 0, 'kitchen', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('kitchen','deep')) c), 'Grease on the range hood and backsplash.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_base, 'Main Bath', 1, 'bathroom', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('bathroom','deep')) c), 'Soap scum on the tub glass, grout needs scrubbing.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', p||'bathroom-clean.svg', true),
    (j_base, 'Living Room', 2, 'living', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('living','deep')) c), 'Dog hair on the couch and baseboards.', p||'living-dirty.svg', p||'living-dirty.svg', p||'living-clean.svg', true),
    (j_base, 'Bedroom', 3, 'bedroom', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('bedroom','deep')) c), 'Dust ceiling fan + under the bed.', p||'bedroom-dirty.svg', p||'bedroom-dirty.svg', p||'bedroom-clean.svg', true);
  insert into payments (job_id, customer_id, amount, kind, created_at) values
    (j_base, c_alex, (q->>'deposit')::numeric, 'deposit', w - interval '3 days'),
    (j_base, c_alex, (q->>'balance')::numeric, 'balance', e + interval '2 hours');
  update profiles set baseline_job_id = j_base where id = c_alex;

  q := compute_quote('subscription_maintenance', 'standard', 1400, 3, 2, '{hardwood,tile}', 'light', 42.2437, -83.6143, null, 'plus');
  w := (hour_local - interval '1 hour') at time zone tz; e := w + interval '3 hours';
  insert into jobs (id, customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote,
    accepted_at, started_at, created_at)
  values (j_active, c_alex, c_crew, 'in_progress', 'subscription_maintenance', 'standard', w, e,
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Same layout as baseline. Spare key in the lockbox, code 4417. Dog (Biscuit) will be in the backyard.',
    '215 N Huron St, Ypsilanti, MI', 42.2437, -83.6143, hub, (q->>'distance_miles')::numeric,
    (q->>'clean_subtotal')::numeric, (q->>'deposit')::numeric, 1400, 3, 2, '{hardwood,tile}', 'light',
    (q->>'labor_hours')::numeric, 'plus', q, now() - interval '2 days', now() - interval '50 minutes', now() - interval '3 days');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url, crew_before_photo_url, crew_after_photo_url, is_completed) values
    (j_active, 'Kitchen', 0, 'kitchen', (select jsonb_agg(c || '{"done":true}') from jsonb_array_elements(room_checkpoints('kitchen','standard')) c), 'Counters + stovetop mainly. Dishes are done.', p||'kitchen-dirty.svg', p||'kitchen-dirty.svg', p||'kitchen-clean.svg', true),
    (j_active, 'Main Bath', 1, 'bathroom', '[{"label":"Toilet","done":true},{"label":"Tub / shower & glass","done":true},{"label":"Sink, vanity & mirror","done":false},{"label":"Floor","done":false}]', 'Tub and mirror.', p||'bathroom-dirty.svg', p||'bathroom-dirty.svg', null, false),
    (j_active, 'Living Room', 2, 'living', room_checkpoints('living','standard'), 'Vacuum couch, the dog shed a lot this week.', p||'living-dirty.svg', null, null, false),
    (j_active, 'Bedroom', 3, 'bedroom', room_checkpoints('bedroom','standard'), 'Change sheets (clean set on the dresser).', p||'bedroom-dirty.svg', null, null, false);
  insert into payments (job_id, customer_id, amount, kind, created_at) values (j_active, c_alex, (q->>'deposit')::numeric, 'deposit', now() - interval '3 days');
  insert into messages (job_id, sender_id, content, created_at) values
    (j_active, c_crew, 'Hi Alex! Jordan here, just arrived and got the key. Starting with the kitchen.', now() - interval '52 minutes'),
    (j_active, c_alex, 'Great, thank you! Biscuit is out back.', now() - interval '48 minutes'),
    (j_active, c_crew, 'Kitchen is done, moving on to the bathroom now.', now() - interval '12 minutes');

  q := compute_quote('baseline_deep', 'deep', 1100, 2, 1, '{carpet,tile}', 'heavy', 42.2689, -83.7362, null, null);
  w := (today_local + interval '1 day 10 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, quote, created_at)
  values (j_maria, c_maria, 'open', 'baseline_deep', 'deep', w, w + interval '5 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Second-floor apartment, buzzer #2B. Street parking on Packard.', '1020 Packard St, Ann Arbor, MI', 42.2689, -83.7362, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 1100, 2, 1, '{carpet,tile}', 'heavy', (q->>'labor_hours')::numeric, q, now() - interval '2 hours');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_maria, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','deep'), 'Oven is pretty bad, sorry!', p||'kitchen-dirty.svg'),
    (j_maria, 'Bathroom', 1, 'bathroom', room_checkpoints('bathroom','deep'), 'Hard water stains on the faucet.', p||'bathroom-dirty.svg'),
    (j_maria, 'Living Room', 2, 'living', room_checkpoints('living','deep'), 'Carpet in here, please spot-treat the stain by the couch.', p||'living-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_maria, c_maria, (q->>'deposit')::numeric, 'deposit');

  q := compute_quote('baseline_deep', 'move_out', 1800, 4, 2.5, '{vinyl}', 'moderate', 42.2508, -83.6301, null, null);
  w := (today_local + interval '2 days 9 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, quote, created_at)
  values (j_dev, c_dev, 'open', 'baseline_deep', 'move_out', w, w + interval '7 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Move-out clean, unit is empty. Need the oven and fridge interiors done for the deposit check.',
    '512 Washtenaw Ave, Ypsilanti, MI', 42.2508, -83.6301, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 1800, 4, 2.5, '{vinyl}', 'moderate', (q->>'labor_hours')::numeric, q, now() - interval '30 minutes');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_dev, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','move_out'), 'Fridge + oven interiors.', p||'kitchen-dirty.svg'),
    (j_dev, 'Bathroom', 1, 'bathroom', room_checkpoints('bathroom','move_out'), 'Full scrub.', p||'bathroom-dirty.svg'),
    (j_dev, 'Bedroom 1', 2, 'bedroom', room_checkpoints('bedroom','move_out'), 'Closet shelves + window tracks.', p||'bedroom-dirty.svg'),
    (j_dev, 'Bedroom 2', 3, 'bedroom', room_checkpoints('bedroom','move_out'), 'Same as bedroom 1.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_dev, c_dev, (q->>'deposit')::numeric, 'deposit');

  q := compute_quote('baseline_deep', 'deep', 2400, 4, 3, '{carpet,hardwood}', 'moderate', 42.5295, -83.7802, null, 'essential');
  w := (today_local + interval '3 days 13 hours') at time zone tz;
  insert into jobs (id, customer_id, status, booking_type, service_tier, scheduled_window, scheduled_end,
    estimated_price, estimated_duration_mins, crew_payout, layout_notes, address, lat, lng, hub_id, distance_miles,
    clean_subtotal, travel_fee, travel_fee_cleaner, deposit_amount, sqft, bedrooms, bathrooms, flooring, condition, labor_hours, plan_id, quote, created_at)
  values (j_priya, c_priya, 'open', 'baseline_deep', 'deep', w, w + interval '6 hours',
    (q->>'total')::numeric, round((q->>'labor_hours')::numeric*60), (q->>'crew_payout')::numeric,
    'Ranch with finished basement. Two cats, they hide. Garage code at the door.',
    '118 W Main St, Brighton, MI', 42.5295, -83.7802, hub,
    (q->>'distance_miles')::numeric, (q->>'clean_subtotal')::numeric, (q->>'travel_fee')::numeric, (q->>'travel_fee_cleaner')::numeric,
    (q->>'deposit')::numeric, 2400, 4, 3, '{carpet,hardwood}', 'moderate', (q->>'labor_hours')::numeric, 'essential', q, now() - interval '20 minutes');
  insert into job_rooms (job_id, room_name, sort_order, room_type, checkpoints, customer_note, customer_photo_url) values
    (j_priya, 'Kitchen', 0, 'kitchen', room_checkpoints('kitchen','deep'), 'Cabinet fronts are sticky.', p||'kitchen-dirty.svg'),
    (j_priya, 'Primary Bath', 1, 'bathroom', room_checkpoints('bathroom','deep'), 'Glass shower door needs descaling.', p||'bathroom-dirty.svg'),
    (j_priya, 'Family Room', 2, 'living', room_checkpoints('living','deep'), 'Cat hair everywhere.', p||'living-dirty.svg'),
    (j_priya, 'Primary Bedroom', 3, 'bedroom', room_checkpoints('bedroom','deep'), 'Ceiling fan + blinds.', p||'bedroom-dirty.svg');
  insert into payments (job_id, customer_id, amount, kind) values (j_priya, c_priya, (q->>'deposit')::numeric, 'deposit');
end $$;
