# ClearSweep v0.2 — BrightClean business model (approved 2026-11-27)

Source: Travis's partner (10+ yrs running BrightClean). "Follow her idea all the way through."
Visual reference: Gemini mockup `/mnt/user-data/uploads/dfa8ba3e-SpotlessDash_Interactive_Prototype.html`
(DoorDash-style; dark Dasher map radar with bottom offer sheet, Online toggle, earnings pill, colored photo-stage
badges, baseline wipe slider, Fast-Verify demo button). Default theme Dasher Red; colors are CSS vars (src/lib/themes.ts) —
always use `brand`, `brand-dark`, `brand-soft` tokens, never hardcode brand hex.

## Business rules (all enforced server-side; DB is live)
- Every new client's first booking is a **baseline Deep Clean** (`baseline_deep`, tier deep or move_out). Other booking
  types are rejected until the baseline job is approved (`profiles.baseline_job_id` set).
- Optional plan chosen at baseline booking (`p_plan`): essential / plus / premium (table `subscription_plans`:
  cadence, maintenance_discount, deep_credits_per_year, rush_discount, perks). Plan activates and credits are granted
  when the baseline is approved.
- After baseline: `one_time` (any tier), `subscription_maintenance` (plan members; standard tier; plan discount),
  `credit_deep` (spend 1 deep-clean credit; price $0 except travel/rush).
- Pricing = owner-editable `rate_card` + nearest active `hubs` row. Inputs: sq ft, bedrooms, bathrooms, flooring[],
  condition (light/moderate/heavy), tier, location, scheduled time, plan. Output `Quote` (src/lib/types.ts) with
  itemized `lines`, `total`, `deposit` (50%), `balance`, `labor_hours`, `crew_payout`, travel split, `rush`.
- Travel fee beyond the hub's free radius ($/mi), split cleaner/business. Rush (within 24 h) +25% (plan discount applies).
- **50% deposit at booking** (payments.kind `deposit`); **balance charged on walk-through approval** (`balance`).
- Cancellation (`cancel_job`): ≥ 48 h before → deposit refunded (`refund`, negative); later → deposit kept (`forfeit`).
  Only while status open/accepted.
- Rooms carry `room_type` and `checkpoints` [{label, done}] (guided checklist per room type, deep adds baseboards etc.).
  Guided detail shots live in `job_photos` (stage customer/before/after, checkpoint label).
- **Digital walk-through**: crew `submit_job` → status `pending_review` (auto-approves after 24 h via pg_cron).
  Customer `review_job(approve=true)` → completed + balance; or flag rooms with notes → status `touch_up`
  (rooms.flagged + flag_note); crew re-uploads After photos and calls `submit_job` again.
- Owner role (`owner@clearsweep.demo`, BrightClean): reads all jobs/payments; edits rate card; manages hubs; overview stats.

## RPCs (supabase().rpc(name, args)) — authoritative SQL in supabase/migrations
- `quote_job({p_booking_type, p_tier, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition, p_lat, p_lng, p_scheduled_window?, p_plan?})` → Quote
- `book_clean({p_booking_type, p_tier, p_address, p_lat, p_lng, p_sqft, p_bedrooms, p_bathrooms, p_flooring, p_condition, p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms: RoomDraft[], p_plan?, p_card_last4?})` → job uuid
- `cancel_job({p_job_id, p_reason?})` → {refunded, deposit, hours_before, cancel_free_hours}
- `accept_job({p_job_id})`, `start_job({p_job_id})`, `set_online({p_online})`
- `crew_update_room({p_room_id, p_before_url?, p_after_url?, p_completed?})` (in_progress / scope_adjustment_pending / touch_up)
- `crew_update_checkpoints({p_room_id, p_checkpoints: Checkpoint[]})`
- `add_job_photo({p_room_id, p_stage: 'before'|'after', p_checkpoint, p_url})` → uuid
- `submit_job({p_job_id})` → SubmitSummary  (requires every room to have an After photo; status in_progress|touch_up)
- `review_job({p_job_id, p_approve, p_flags?: [{room_id, note}]})` → FinalizeSummary | {flagged_rooms}
- `request_scope_adjustment({p_job_id, p_price, p_mins, p_reason})` (p_price = new TOTAL), `respond_scope_adjustment({p_adjustment_id, p_approve})`
- Owner: `update_rate_card({p: Partial<RateCard>})`, `upsert_hub({p_id|null, p_name, p_operator, p_address, p_lat, p_lng, p_free_radius_miles?, p_active?})` → uuid, `owner_overview()` → stats + `demand` [{lat,lng,value,status,distance}]
- `reset_demo()` — reseeds jobs/hub/demo profiles (does NOT touch the rate card).
- Old `book_job` is obsolete (rejects new booking types). `complete_job` = alias of `submit_job`.

## Tables readable by clients (RLS)
profiles (all), jobs (own / open-for-crew / owner all), job_rooms + job_photos (can_view_job), payments (participants/owner),
messages, scope_adjustments (participants), rate_card, hubs, subscription_plans (all authenticated).
Realtime: jobs, job_rooms, job_photos, scope_adjustments, messages, profiles, payments, rate_card, hubs.

## Demo data (reset_demo)
Hub: BrightClean Ypsilanti (410 E Cross St, 42.2459,-83.6087), 10 mi free radius from rate card.
Alex (customer@): Plus plan, 2 deep credits, baseline completed, maintenance clean in progress (Kitchen done, Main Bath before-only).
Open jobs (new clients' baselines): Maria Ann Arbor 6.7 mi $729 heavy; Dev Ypsilanti move-out $991.88; Priya Brighton 21.5 mi $1,085.60 incl $23 travel.
Crew: Jordan (crew@). Owner: owner@. Password for all: clearsweep-demo.
