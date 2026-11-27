# ClearSweep — Design (approved 2026-11-27)

## Intent
A demo-ready, two-sided residential cleaning marketplace whose differentiator is radical visual
transparency: customers photograph every room before booking so crews see the exact scope, and
crews post room-by-room before/after photos live. Built to be shown (portfolio / pitch), so it must
be immediately testable on two devices with simulated payments.

Source spec: Travis's "Project Specification: Transparent Two-Sided Cleaning Marketplace (MVP Demo)".

## Goals
- Customer: tier choice with checklists, 3-step booking wizard (location+tier → room photos+notes →
  time+transparent estimate → simulated checkout), live tracker with room feed, baseline comparison
  for subscription maintenance cleans, live chat, scope-adjustment approval.
- Crew: DoorDash-Driver-style radar (Leaflet/OSM map + feed within radius, photo thumbnails before
  accepting), one-tap accept, scope check, room-by-room before/after checklist, complete job with
  payout summary, live chat.
- Payments: Pay-Per-Clean (+1 Clean Credit on completion; 5 credits = free Deep Clean) and
  Subscription (baseline Deep Clean first → discounted maintenance cleans).
- Everything live via Supabase Realtime. Visible version number. Reset/Load Demo Data button.

## Non-goals
Real payments (Stripe), real geocoding, live GPS tracking of crews, push notifications,
multi-crew dispatch logic, crew onboarding/background checks.

## Anti-goals
- A demo that needs setup before it shows anything (seed must make both views interesting at once).
- Business rules enforced only in the browser (prices/credits/status must be server-side).

## Approaches considered
1. **Next.js + Supabase + Vercel (chosen — Travis specified the stack).** Real auth, realtime,
   storage; deployable URL; same code path to a production app.
2. Single-file artifact with artifact DB — fastest, but not a real app/repo; rejected.
3. React Native — better native camera, but slower to demo and no web URL; rejected.

## Decisions (Travis approved)
- Demo login: two one-tap accounts (customer / crew), role switcher in header.
- Pricing: base + per room by tier (standard 60+25/room, deep 120+45/room, move-out 150+55/room;
  minutes 30+30, 60+50, 60+60). Subscription maintenance = Standard tier at 20% off.
- Crew payout = 75% of job price (redeemed free deep cleans still pay the crew full 75%).
- Redeem: 5 credits → pay-per-clean Deep Clean at $0; redeemed cleans don't earn a credit.
- Name "ClearSweep", version shown as v0.1.0.

## Builder's calls (Claude)
- All state transitions via SECURITY DEFINER RPCs (book_job, accept_job, start_job,
  crew_update_room, request_scope_adjustment, respond_scope_adjustment, complete_job, reset_demo);
  tables are read-only to clients except messages insert.
- Client-rendered app (no SSR auth) — simplest for a PWA demo.
- Demo geocoder: known demo addresses resolve exactly; others jitter around Ypsilanti, MI.
- Demo room photos are bundled SVG illustrations (dirty/clean pairs) — no stock-photo licensing.
- Crew radius default 25 mi.
