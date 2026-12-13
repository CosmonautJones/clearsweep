# ClearSweep — System Architecture & Workflow Documentation

> **System:** ClearSweep (`v1.0.0`) — BrightClean's mobile-first, photo-verified home cleaning platform
> **Repository:** `CosmonautJones/clearsweep`
> **Updated:** December 8, 2026

---

## 1. Environments & Deployment Topology (Demo vs. Live)

ClearSweep runs **one codebase** (`main` branch) deployed to **two paired Vercel + Supabase environments** that update together on merge to `main`. Database migrations in `supabase/migrations/` (25 files as of v1.0.0) are applied to **Demo first** (preserving the 6-month `sim` dataset) for verification, and then to **Live**.

| Layer | Demo (`clearsweep`) | Live (`clearsweep-live`) |
| --- | --- | --- |
| **Vercel Project** | `clearsweep` | `clearsweep-live` |
| **Production URL** | `https://clearsweep.vercel.app` | `https://clearsweep-live.vercel.app` |
| **Preview Deploys** | Points to Demo Supabase | Points to Demo Supabase (Preview-only env overrides) |
| **Supabase Project** | `clearsweep` (`us-east-2`) | `clearsweep-live` (`us-east-2`) |
| **App Mode Flag** | `NEXT_PUBLIC_APP_MODE` unset → `"demo"` | `NEXT_PUBLIC_APP_MODE=live` (Production only) |
| **DB `app_settings`** | `live = false`, `payments_mode = simulated` | `live = true`, `payments_mode = stripe` |
| **Payments** | Simulated instant balance/deposit (`confirm_clean`) | Stripe PaymentIntents / SetupIntents + Webhooks + Task Queue |
| **Geocoding** | Built-in Michigan fallback (no Geoapify key) | Geoapify autocomplete + HMAC-signed 30-min location tokens |
| **Notifications** | In-app Realtime bell | In-app + Web Push (VAPID) + Email (Resend/SMTP) + SMS (Twilio + inbound `STOP`/`START` webhook) |

---

## 2. High-Level System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients (Mobile PWA & Desktop Browser)"]
        CUST["Customer UI (/customer/*)"]
        CREW["Crew UI (/crew/*)"]
        OWN["Owner Console (/owner/*)"]
        SW["Service Worker (public/sw.js + Web Push)"]
    end

    subgraph Vercel["Next.js 15 App Router (Vercel Node.js Runtime)"]
        PAGES["Static/Client Pages + AppShell + Security Headers/CSP"]
        API_PAY["/api/checkout/* & /api/payments/*"]
        API_WH["/api/stripe/webhook & /api/twilio/webhook"]
        API_GEO["/api/geocode"]
        API_NOTIF["/api/notify/dispatch"]
        API_INV["/api/invites/send"]
        API_PHOTO["/api/photos/cleanup"]
    end

    subgraph Supabase["Supabase Platform (Postgres 17 + Auth + Storage + Realtime)"]
        AUTH["Supabase Auth (JWT Sessions)"]
        PG["Postgres (24 public + 4 private tables, RLS, 80+ RPCs)"]
        RT["Supabase Realtime (10 published tables)"]
        STOR["Private Storage Bucket: job-photos (signed URLs)"]
        CRON["pg_cron (7 jobs) + pg_net Triggers"]
    end

    subgraph External["Third-Party Services"]
        STRIPE["Stripe (PaymentIntents, SetupIntents, Refunds, Webhooks)"]
        GEO["Geoapify Autocomplete API"]
        PUSH["Web Push Services (FCM, Apple, Mozilla, Edge)"]
        MAIL["Resend / SMTP (Email)"]
        SMS["Twilio REST API (Outbound + Inbound SMS)"]
        OSM["OpenStreetMap Tiles (Leaflet Maps)"]
    end

    CUST & CREW & OWN -->|"Browser Supabase Client (JWT + RLS/RPC)"| AUTH & PG & RT & STOR
    CUST & CREW & OWN -->|"Bearer JWT JSON Requests"| API_PAY & API_GEO & API_INV
    CUST & CREW & OWN -->|"Map Tiles"| OSM
    SW -->|"Push Subscription"| PG

    API_PAY -->|"Service Role RPCs"| PG
    API_PAY -->|"Card / Off-session / Refund"| STRIPE
    STRIPE -->|"Signed Webhook"| API_WH -->|"Service Role RPCs"| PG
    SMS -->|"Signed Inbound STOP/START"| API_WH

    API_GEO -->|"Autocomplete"| GEO
    API_INV -->|"Invite Email"| MAIL

    CRON -->|"pg_net + x-payments-secret"| API_PAY
    CRON -->|"pg_net + x-notify-secret"| API_NOTIF
    API_NOTIF --> PUSH & MAIL & SMS
    PUSH --> SW
```

### Database-First Business Logic Pattern
Authoritative state transitions, pricing math, financial accounting, and authorization rules live inside **PostgreSQL `SECURITY DEFINER` RPCs**:
- **Browser → Supabase:** Reads go through Row-Level Security (`jobs`, `job_rooms`, `job_photos`, `messages`, `payments`, `notifications`, `hubs`, `rate_card`, `subscription_plans`, `job_reviews`, `job_access`, `crew_vetting`, `job_owner_notes`, `crew_payouts`, `audit_logs`); mutations go through RPCs.
- **Owner checks:** every owner-only policy and RPC goes through `public.is_owner()`. Since 1.7.0 it also
  requires a session that passed the authenticator code (`aal2` in the JWT) once the owner has a verified
  factor in `auth.mfa_factors`; on live, `OwnerTwoStepGate` in `AppShell` asks for the code before owner screens.
- **Page guard (1.9.0):** `src/middleware.ts` runs before `/customer`, `/crew` and `/owner` pages. It reads cookies only
  (`pageGuard.ts`: is there a Supabase session cookie, and the `ss_role` cookie that `AuthProvider` writes after
  loading the profile) and redirects a signed-out visitor to sign-in, or a signed-in person to their own area,
  before any of the page is sent. It makes no network calls and never refreshes tokens. It is about what people
  see, not about data: when it can't tell, the page loads and the in-app guard in `AppShell` decides, and the
  database (RLS) is what protects the data either way.
- **Crew invite page (1.9.0):** `crew_invite_info(token)` shows a signed-out visitor only the invitee's first name
  and a masked address (`j•••@example.com`). The full address comes back only to a session signed in with that same
  address. `accept_crew_invite` still enforces the match.
- **Shared rate limits (1.9.0):** the daily geocode caps (per user and for the whole business) are counted in
  `private.rate_hits` through `public.take_rate_hit()` (service role only), so they hold across every server
  instance. Short per-minute limits stay in memory; if the database can't be reached, the routes fall back to memory.
- **Content-Security-Policy:** `script-src` keeps `'unsafe-inline'` on purpose; the reason is in `next.config.ts`.
- **Next.js API Routes:** Strictly handle external side effects requiring server secrets — Stripe checkouts/off-session charges/refunds/webhooks, Twilio inbound/outbound SMS, Geoapify geocoding + HMAC tokens, Resend/SMTP invites & notifications, and Web Push VAPID delivery.

---

### AI Assistant Booking Door (1.10.0)

A public, sign-in-free door lets a customer's own AI assistant price a clean, list open arrival windows and
make a booking link: `POST /api/mcp` (remote MCP server, Streamable HTTP, stateless JSON) and
`/api/assistant/v1/{services,quote,availability,booking-requests,openapi.json}`, plus `/llms.txt`. Both doors
share `src/lib/assistant/door.ts`. It runs on the public anon key and can reach only two database functions,
`assistant_rules()` and `assistant_quote()` (migration 32), which return rate-card prices and policies and no
customer, hub, distance or payout data. Nothing is written: the link (`/customer/book/assist/<code>`) opens
`BookWizard` prefilled, and the customer adds the address and pays the deposit through the normal checkout.
Per-caller limits use `take_rate_hit` when the service key is set. Details: `docs/assistants/booking-door.md`.

## 3. Core Data Model & State Machines

### Database Tables
- **People & Access:** `profiles`, `crew_invites`, `crew_vetting`, `push_subscriptions`
- **Pricing & Coverage:** `app_settings`, `rate_card`, `hubs`, `subscription_plans`
- **Jobs & Proof of Work:** `jobs`, `job_rooms`, `job_photos`, `job_access` (door codes), `job_owner_notes`, `scope_adjustments`, `messages`, `job_reviews`
- **Money, Payroll & Audit:** `payments`, `payment_owner_notes`, `checkout_sessions`, `payment_tasks`, `stripe_events`, `crew_payouts`, `audit_logs`, `private.stripe_customers`, `private.terms`
- **Notifications & Automation:** `notifications`, `private.notify_config`, `private.payments_config`

### Job Lifecycle State Machine (`jobs.status`)

```mermaid
stateDiagram-v2
    [*] --> open: Customer books or Recurring cron
    open --> accepted: Crew accepts (accept_job) or Owner assigns (assign_job)
    open --> cancelled: Customer/Owner cancels or deposit_visit fails

    accepted --> open: Crew hands back (release_job) / Owner unassigns / Crew no-show
    accepted --> in_progress: Crew starts (start_job, live <=2h before window)
    accepted --> scope_adjustment_pending: Crew requests price/time change
    accepted --> cancelled: Customer/Owner cancels or Customer no-show

    in_progress --> scope_adjustment_pending: Crew requests price/time change
    in_progress --> pending_review: Crew submits Before+After photos (submit_job)
    in_progress --> cancelled: Owner cancels or Customer no-show

    scope_adjustment_pending --> accepted: Customer responds or Crew/Owner withdraws (prev=accepted)
    scope_adjustment_pending --> in_progress: Customer responds or Crew/Owner withdraws (prev=in_progress)
    scope_adjustment_pending --> cancelled: Owner cancels

    pending_review --> completed: Customer approves (review_job) or 24h auto_approve_due()
    pending_review --> touch_up: Customer flags room(s) for touch-up
    pending_review --> cancelled: Owner cancels

    touch_up --> pending_review: Crew uploads fresh After photo(s) & resubmits
    touch_up --> cancelled: Owner cancels

    completed --> [*]
    cancelled --> [*]
```

### Payment Task Queue (`payment_tasks.status`)
Used in Stripe mode for off-session `balance`, `deposit_visit`, `tip`, `cancel_fee`, and `refund` operations:
- `queued` → `processing` (claimed via `FOR UPDATE SKIP LOCKED` by `/api/payments/run`)
- `processing` → `done` (succeeded) | `queued` (retryable decline on `balance`/`deposit_visit` scheduled for Day 1 / Day 3) | `failed` (3rd decline, immediate decline on `tip`/`cancel_fee`, or parked `outcome_unknown = true` after 23h)
- `queued` → `cancelled` (job cancelled, paid offline, waived, or written off)
- `failed` → `queued` (customer card-update retry, owner retry, or owner resolves unknown as not charged)

### Scheduled Jobs (`pg_cron`, UTC)
| Job | Schedule | Function | Purpose |
| --- | --- | --- | --- |
| `clearsweep-auto-approve` | `*/10 * * * *` | `public.auto_approve_due()` | Approves `pending_review` cleans past `auto_approve_at` (24h default) |
| `clearsweep-recurring` | `0 15 * * *` | `public.generate_recurring_visits()` | Books active non-delinquent subscribers' next maintenance visit |
| `clearsweep-notify-due` | `*/10 * * * *` | `public.notify_due()` | Enqueues 4h review reminders and day-before visit reminders |
| `clearsweep-notify-flush` | `*/5 * * * *` | `private.flush_notifications()` | Invokes `/api/notify/dispatch` via `pg_net` using crash-safe `notify_claim_batch` |
| `clearsweep-payments-flush` | `*/5 * * * *` | `private.flush_payments()` | Expires stale checkouts, sweeps paid unbooked checkouts, parks >23h unknown tasks, kicks `/api/payments/run` |
| `clearsweep-cleanup` | `0 7 * * 0` | `private.cleanup_old_data()` | Weekly retention cleanup of expired checkouts (90d), read notifications (180d), and cron logs (30d) |
| `clearsweep-overdue` | `*/10 * * * *` | `private.flag_overdue_jobs()` | 1.5.0 (migration 26). Alerts owners and the cleaner once when a booked clean is 30 min late to start, owners when an open clean has no cleaner 2h before its window, and the customer once that window starts. Windows from the last 12h only; nothing is cancelled or charged |
| `clearsweep-rate-hits-cleanup` | `15 4 * * *` | inline `delete` | 1.9.0 (migration 30). Deletes expired rows of `private.rate_hits` |
| `clearsweep-photo-cleanup` | `30 7 * * 0` | `private.kick_photo_cleanup()` | 1.8.0 (migration 29). Calls `/api/photos/cleanup` via `pg_net`, which deletes photos of cleans finished more than `app_settings.photo_keep_days` (default 180) ago and uploads unused after 7 days, through the Storage API, then clears their references |

---

## 4. Role Screen & Capability Matrix

| Role | Routes | Capabilities (v1.0.0) |
| --- | --- | --- |
| **Public / Auth** | `/`, `/signup`, `/login`, `/forgot-password`, `/reset-password`, `/invite/[token]`, `/terms`, `/privacy`, `/help` | Live landing or Demo 4-seat switcher, signup/login (`?next=` preserved), password recovery, invite-only crew onboarding, Terms, Privacy, Help & FAQ, Light/Dark/System theme |
| **Customer** | `/customer`, `/customer/book`, `/customer/jobs`, `/customer/jobs/[id]`, `/customer/billing` | 4-step booking wizard (rooms started from the bed and bath counts, optional room photos, prefilled saved notes, reusable baseline room photos, itemized quote, calendar picker, Stripe Elements/saved card), live job tracker, On-My-Way ETA, private entry notes, chat, scope approval, Before/After & Baseline walk-through slider + photo lightbox + touch-up quick chips, 2-step approval, tipping, 1–5 star rating, post-clean issue reporting, reschedule/cancel, self-retry for failed balances/cancel fees, full subscription management (join/switch/pause/skip/cancel + 12-visit credit progress), centralized Billing & Printable Receipts, push/email/SMS toggles |
| **Crew** | `/crew`, `/crew/jobs`, `/crew/jobs/[id]`, `/crew/earnings` | Privacy-preserving Radar (`crew_radar_jobs` with approximate area + jittered pins), Sort pills & Carousel/List view, proactive conflict detection, persisted radius, editable base address & weekly availability, online toggle, accept/hand-back, Google Maps directions, On-My-Way ETA, door codes, room checklists, Before/After & detail photo capture with retry & lightbox, scope request & withdraw, on-site lockout alert, chat, earnings hero + 7-day chart + pay-period filter + recorded payroll history + CSV export, 90-day star rating |
| **Owner** | `/owner`, `/owner/jobs`, `/owner/customers`, `/owner/crew`, `/owner/hubs`, `/owner/pricing` | Overview KPIs + Urgent Attention alerts + Period Revenue strip + System Status + multi-hub demand map + next-hub insight + unpaid balances / cancel fees / low ratings + recurring trigger; Paged searchable/filterable Jobs with CSV export, enriched Job Detail (contact links, entry notes, scope adjustments, ratings, tips, photo lightbox), assign/reschedule/cancel/no-show/offline-pay/unknown-payment resolution/manual & partial refunds; Clients CRM directory with search/filters, detail drawer, and credit adjustments; Crew Roster + Payroll ledger (`Record payout` + CSV) + vetting + invites; Hubs CRUD with per-hub stats, multi-hub rings & safe deletion; Rate card editor with unsaved-changes guard + quote simulator |
