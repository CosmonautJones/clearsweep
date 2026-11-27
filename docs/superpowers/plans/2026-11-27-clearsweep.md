# ClearSweep Implementation Plan

> **For agentic workers:** Three parallel feature agents (Tasks 2–4) build on the Task 1 foundation,
> then an independent reviewer (Task 5). Each agent owns only the files listed for its task.

**Goal:** Ship the ClearSweep demo PWA (customer + crew + live sync) to Vercel.

**Architecture:** Client-rendered Next.js App Router app over Supabase. All business rules live in
Postgres RPCs; the UI reads tables (RLS-scoped), calls RPCs, and refetches on Realtime events.

**Tech Stack:** Next.js 15, React 19, TypeScript, Tailwind v4, lucide-react, Supabase
(auth/postgres/realtime/storage), Leaflet + react-leaflet (OSM tiles), browser-image-compression.

**Spec:** `docs/superpowers/specs/2026-11-27-clearsweep-design.md`

## Global Constraints
- Mobile-first, max-w-md frame, bottom nav, card UI, status badges (DoorDash/Uber feel).
- Version visible in header: `APP_VERSION` from `src/lib/version.ts`.
- Never write tables directly except `messages` insert — use RPCs (see Interfaces).
- Numeric columns may arrive as strings: wrap with `num()` from `src/lib/types.ts`.
- `npx tsc --noEmit` and `npm run build` must pass with zero errors.
- Leaflet must load client-only (`next/dynamic` with `ssr: false`).

## Review Focus
1. Two devices: a status change / photo / message on one appears on the other within seconds without refresh.
2. Double-accept: second crew tapping Accept on a taken job sees "already taken", not a crash.
3. Customer with < 5 credits cannot redeem; maintenance booking blocked without a baseline.
4. Complete Job stays disabled until every room has an After photo.
5. Huge phone photos (10 MB HEIC/JPEG) upload after compression; failed upload shows an error, not a hang.

---

### Task 1: Foundation (done by lead)
Schema + RPCs + seed applied (migrations in `supabase/migrations`), `src/lib/*`, AuthProvider,
AppShell, UI kit, PhotoCapture, landing/demo login, layouts, shared-component stubs.

**Produces (Interfaces):**
- RPCs: `book_job(p_booking_type, p_service_tier, p_address, p_lat, p_lng, p_scheduled_window, p_scheduled_end, p_layout_notes, p_rooms jsonb, p_redeem_credits, p_card_last4) → uuid`;
  `accept_job(p_job_id)`; `start_job(p_job_id)`; `crew_update_room(p_room_id, p_before_url?, p_after_url?, p_completed?)`;
  `request_scope_adjustment(p_job_id, p_price, p_mins, p_reason) → uuid`; `respond_scope_adjustment(p_adjustment_id, p_approve)`;
  `complete_job(p_job_id) → CompletionSummary`; `reset_demo()`.
- `useAuth()`, `useRealtime(subs, onChange, deps)`, `supabase()`, `uploadPhoto()`, `estimate()`, `TIER_INFO`,
  format helpers, `milesBetween`, `demoGeocode`, UI kit (`Button, Card, StatusBadge, Pill, Photo, Sheet, ...`), `PhotoCapture`.
- Shared component signatures (stubs in `src/components/{demo,chat,scope,checkout,map}`).

### Task 2: Shared components (agent "shared")
Files: `src/components/{demo,chat,scope,checkout}/*`, `public/demo/rooms/*.svg`, `public/icons/*`, `public/manifest.webmanifest`, `public/sw.js` (+ registration).
- DemoMenu, ChatButton/ChatDrawer, ScopeAdjustmentPrompt/ScopeAdjustmentButton, SimulatedCheckout/PaymentHistory — keep stub signatures exactly.
- 8 room SVGs: `{kitchen,bathroom,living,bedroom}-{dirty,clean}.svg` (paths referenced by seed).
- Verify: tsc + build pass.

### Task 3: Customer screens (agent "customer")
Files: `src/app/customer/**`, `src/components/customer/**`, `src/lib/pricing.test.ts` (+ vitest config).
- Home (credits progress, subscription card, booking options, active job card), Book wizard (3 steps + checkout), My Cleans list, Job tracker (status bar, room feed, baseline toggle, scope prompt, chat, receipts).
- Test: pricing parity — `estimate('deep',3,'pay_per_clean').price === 255`, `estimate('move_out',4,'pay_per_clean').price === 370`, `estimate('standard',2,'subscription_maintenance').price === 88` and `.mins === 90`, redeem → 0.

### Task 4: Crew screens (agent "crew")
Files: `src/app/crew/**`, `src/components/crew/**`, `src/components/map/JobMap.tsx`.
- Radar (map + feed within radius, thumbnails, one-tap Accept), My Jobs, Active job (scope check, start, room checklist with before/after, complete + payout summary, chat), Earnings.

### Task 5: Review + deploy (lead + reviewer agent)
Independent review against the spec and Review Focus; fix; push to `CosmonautJones/clearsweep`; deploy to Vercel with env vars.
