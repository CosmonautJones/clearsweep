# ClearSweep real pilot — design

Date: 2026-11-28 · Status: approved in chat by Travis ("let's get to it")

## Why

ClearSweep v0.3 is a demo: the only way in is a shared-password role switcher, anyone can
act as owner, any signed-in user can read every profile, addresses are located by a fake
geocoder, and checkout is simulated. BrightClean wants to run real cleans on it.

## Decisions (made by Travis)

- **Who:** public customers can sign up; cleaners are BrightClean's own crew, invite-only.
- **Dispatch:** cleaners can claim open jobs *and* the owner can assign / reassign.
- **Payments:** real cards from day one.
- **Demo:** stays public, fully separate from the real app.

## Approach

One codebase, two environments. `NEXT_PUBLIC_APP_MODE` is `demo` (default) or `live`.

| | Demo | Live |
|---|---|---|
| Vercel project | `clearsweep` (today's) | new `clearsweep-live`, own domain |
| Supabase project | `qlangzzfylhzszstkovc` (today's) | new project, paid plan |
| Entry | role switcher, reset button | sign-up / login only |
| Payments | simulated | Stripe (phase 3) |

Both databases run the same migrations. A production database is finalised by running
`select public.go_live('<owner email>')` once: it removes the seeded demo accounts and data,
disables `reset_demo`, and promotes the named (already signed-up) user to owner.

Rejected: a forked codebase (drifts); one database with a demo flag (one bug exposes clients).

**Payments (phase 3):** one Stripe account for BrightClean. Customers pay BrightClean; she pays
her crew through payroll; the app reports earnings. This is Claude's call — Stripe Connect is
only needed when the app itself pays cleaners or partner companies join.

**Notifications (phase 2):** email + web push first. SMS after carrier registration clears.

**Out of the pilot:** AI photo estimates, commercial side, franchising, demand pricing.

## Phases

1. **Safe foundation (v0.4)** — this document's detailed section below.
2. **Run the business (v0.5)** — owner assign/reassign alongside claim; email + push for every
   job event; recurring visits generated from the plan; owner tools (add client, edit booking,
   no-show handling).
3. **Real money (v0.6)** — Stripe: card saved at booking, deposit charged, balance charged on
   approval/auto-approve, refunds/forfeits via the cancellation rules, receipts, failed cards.
4. **Launch (v1.0)** — terms/privacy/cancellation pages, monitoring, backups, staff dry run,
   first 5 real clients.

## Anti-goals

- A real customer's address, entry notes or photos visible to anyone but that customer, the
  assigned cleaner, and the owner (open jobs: active BrightClean crew may see address and room
  photos, never entry notes).
- Any path by which a visitor makes themselves crew or owner.
- The demo behaving differently after this work, other than private photo links.

---

# Phase 1 — contracts (v0.4.0)

## Mode

`src/lib/mode.ts`:

```ts
export type AppMode = "demo" | "live";
export const APP_MODE: AppMode = process.env.NEXT_PUBLIC_APP_MODE === "live" ? "live" : "demo";
export const IS_LIVE = APP_MODE === "live";
export const IS_DEMO = !IS_LIVE;
```

## Database — migration `20261129000015_pilot_foundation.sql`

New columns
- `profiles.phone text`, `profiles.crew_active boolean not null default true`.
  Column grant for self-update becomes `(full_name, phone, address, lat, lng, crew_radius_miles)`.
- `rate_card.max_service_miles numeric not null default 30` (editable via `update_rate_card`).

New tables (RLS on, no direct writes)
- `app_settings (id int primary key check (id = 1), live boolean not null default false)`; one row.
  Readable by `authenticated`.
- `crew_invites (id uuid pk, email text not null, full_name text, token uuid not null unique
  default gen_random_uuid(), invited_by uuid, created_at, expires_at default now() + 14 days,
  accepted_by uuid, accepted_at, revoked_at)`. Email stored lower-cased. Owner-only read.
- `job_access (job_id uuid pk references jobs on delete cascade, notes text not null,
  updated_at)`. Read: the job's customer, its assigned crew, owner. Never open-job crew.

Changed
- `handle_new_user`: role is always `customer`; copies `full_name` and `phone` from metadata.
- `is_crew()`: true only when `role = 'crew' and crew_active`.
- `profiles_read`: `id = auth.uid() or is_owner()` only.
- Storage bucket `job-photos` becomes private. `storage.objects` select policy for the bucket:
  own folder, or owner, or `public.can_view_photo(name)`.
- `compute_quote` result gains `serviceable boolean` and `max_service_miles`; not serviceable
  when the nearest active hub is farther than `max_service_miles` or no active hub exists.
  `book_clean` raises `'Outside our service area'` (errcode `CS005`) when not serviceable.
- `reset_demo` raises `'Demo account required'` when `app_settings.live`.
- `anon` loses execute on every `public` function.

New functions (all `security definer`, `search_path = public`, execute granted to
`authenticated` only unless noted)
- `job_people(p_job_id uuid) returns table (id uuid, full_name text, role text)` — the job's
  customer and assigned crew; caller must pass `can_view_job` or be owner.
- `people_names(p_ids uuid[]) returns table (id uuid, full_name text)` — only ids that share a
  job with the caller (or any id for owner; for active crew also customers of open jobs).
- `can_view_photo(p_name text) returns boolean` — true when some `job_rooms`
  (`customer_photo_url`, `crew_before_photo_url`, `crew_after_photo_url`) or `job_photos.url`
  equals `'sb://job-photos/' || p_name` on a job where `can_view_job` or `is_owner()`.
- `set_job_access(p_job_id uuid, p_notes text) returns void` — job's customer only; empty
  notes deletes the row; max 1000 chars.
- `invite_crew(p_email text, p_full_name text) returns jsonb` `{id, token, email, expires_at}`
  — owner only; re-inviting an email with a pending invite replaces it.
- `revoke_crew_invite(p_id uuid) returns void` — owner only.
- `crew_invite_info(p_token uuid) returns jsonb` `{email, full_name, valid}` — callable by
  `anon` and `authenticated` (the invite page needs it before sign-up). Reveals nothing else.
- `accept_crew_invite(p_token uuid) returns void` — caller's `auth.users.email` must equal the
  invite email (case-insensitive) and be confirmed; invite must be pending and unexpired;
  caller must currently be a `customer` with no jobs. Sets `role = 'crew'`, `crew_active = true`.
  Errors: `'This invite is no longer valid'`, `'Sign in with the invited email address'`.
- `list_crew() returns jsonb` — owner only: `{members: [{id, full_name, email, phone,
  crew_active, online, jobs_completed}], invites: [{id, email, full_name, created_at,
  expires_at}]}` (pending invites only; token is not returned here).
- `set_crew_active(p_user uuid, p_active boolean) returns void` — owner only; target must be
  crew. Deactivating also sets `online = false`. Jobs already accepted stay assigned.
- `go_live(p_owner_email text) returns void` — **no grant to anon/authenticated** (SQL editor /
  service role only). Deletes the seven seeded `@clearsweep.demo` users and their jobs, sets
  `app_settings.live`, promotes the user with that email to `owner`. Fails if the email has
  no account.

Photo references
- New uploads are stored as `sb://job-photos/<object path>`. Existing values (`/demo/...`,
  `https://...`) keep working unchanged.

Tests: `tests/pilot-foundation.sql`, same style as `tests/booking-workflow.sql`
(`begin; … rollback;`), covering every rule above including the negative cases.

## App

Auth (live mode)
- Routes: `/login`, `/signup`, `/forgot-password`, `/reset-password`, `/invite/[token]`.
- `useAuth()` gains `signIn(email, password)`, `signUp({email, password, fullName, phone})`,
  `sendPasswordReset(email)`, `updatePassword(password)`. `signInDemo` stays, demo only.
- Sign-up creates a customer. Email confirmation link returns to `/login?confirmed=1`.
- Password rule: at least 10 characters.
- `/invite/[token]`: shows who invited; signed-out → sign up or log in with the invited email
  (email field locked); signed-in with the matching email → "Join the BrightClean crew" calls
  `accept_crew_invite`, then routes to `/crew`.
- In live mode the landing page shows "Get started" / "Log in" instead of demo roles; the
  header shows an account menu (name, phone, sign out) instead of the role switcher; the demo
  menu, reset button and "how to demo" copy are not rendered.
- Role guard: each of `/customer`, `/crew`, `/owner` redirects a signed-in user with a
  different role to their own home, and signed-out users to `/login` (live) or `/` (demo).

Owner
- New `/owner/crew` tab: invite by email + name (shows a copyable invite link; email delivery
  arrives in phase 2), pending invites with revoke, crew list with activate/deactivate.
- Rate card form gains "Service area limit (miles)".

Address lookup
- `GET /api/geocode?q=<text>` → `{results: [{label, lat, lng}]}` (max 5). Requires a valid
  Supabase session bearer token. Provider: Geoapify (`GEOAPIFY_API_KEY`, server-only), biased
  to Michigan. Demo mode without a key falls back to `demoGeocode`; live mode without a key
  returns 503 `{error: "Address lookup is not configured"}`.
- `AddressInput` component: debounced suggestions; in live mode a suggestion must be picked
  before continuing. Used in the booking wizard and the owner hub form.

Service area
- When the quote has `serviceable === false` the wizard blocks "Continue" and says
  "We don't serve this address yet — we cover up to N miles from our hub."

Entry notes
- Booking step 1 gains "Entry instructions (door code, lockbox, pets)". Saved with
  `set_job_access` right after `confirm_clean` succeeds; shown to the customer and to the
  assigned cleaner (not on open-job cards). Layout notes keep their current meaning.

Private photos
- `uploadPhoto` returns `sb://job-photos/<path>`.
- `usePhotoUrl(ref)` / `resolvePhotoUrls(refs)` in `src/lib/photos.ts` turn refs into signed
  URLs (1 h, cached in memory, batched); non-`sb://` values pass through. Every place that
  renders a stored photo goes through it.

Profile reads
- Any read of another user's profile row is replaced with `job_people` / `people_names` /
  `list_crew` / the existing owner RPCs.

Version: `0.4.0`, visible badge unchanged.

## Left to the builders

Visual design of the new screens (follow the existing components and tokens), copy details,
internal file layout.

## What only Travis and his partner can do

Domain; paid Supabase project for production; Geoapify key; custom email sender (SMTP) in
Supabase Auth; Stripe account (phase 3); her real rate card and service radius; legal review
of terms.
