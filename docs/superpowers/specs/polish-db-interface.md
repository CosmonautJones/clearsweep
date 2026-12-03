# Polish 0.7.0 — database interface

Migration: `supabase/migrations/20261203000020_polish.sql`. Tests: `tests/polish.sql`.
Contract between the database and the payment routes / UI for the 0.7.0 polish round. Kept in
step with the migration. Everything in `phase3-db-interface.md` still holds unless this file
says otherwise.

Conventions (unchanged): arguments are passed by name exactly as written; errors are plain
`raise exception` messages meant for the user (PostgREST `message`) with a custom `code`
where one is listed; a function marked **client** is callable with a signed-in user's token
(`authenticated`); one marked **service** only with the service-role key (`anon` and
`authenticated` get `permission denied`).

New error codes: `CS008` cleaner not vetted, `CS009` date beyond the booking horizon,
`CS010` card cannot be removed right now, `CS011` invite email limit.

Defaults keep the demo as it is: `require_crew_vetting = false`, `max_days_ahead = 90`,
`payments_mode = 'simulated'`.

## A1. Cleaner vetting

### Columns / tables the client reads

- `app_settings.require_crew_vetting boolean` (default `false`). Read it with the row the app
  already reads: `select live, payments_mode, require_crew_vetting from app_settings`.
- `crew_vetting (crew_id, id_checked, background_checked, insured, note, checked_by,
  checked_at)`: **owner-only** by RLS. A customer or cleaner selecting from it gets zero rows.
  No client writes. The owner screen does not need to read the table: `list_crew()` carries it.

### `list_crew()` — client, owner (extended, same shape plus new keys)

```json
{ "require_vetting": false,
  "members": [ { "id": "…", "full_name": "…", "email": "…", "phone": "…", "crew_active": true,
                 "online": false, "jobs_completed": 3,
                 "vetting": { "id_checked": true, "background_checked": true, "insured": false,
                              "note": "… or null", "checked_at": "… or null", "cleared": true } } ],
  "invites": [ { "id": "…", "email": "…", "full_name": "…", "created_at": "…", "expires_at": "…",
                 "emailed_at": "… or null" } ] }
```

`vetting` is always present (all `false`, `note` and `checked_at` null when the owner has
never saved it). `cleared` = `id_checked AND background_checked`: that is exactly what the
gate tests.

### `owner_set_crew_vetting(p_crew_id uuid, p_id_checked boolean, p_background_checked boolean, p_insured boolean, p_note text) returns jsonb` — client, owner

Saves the whole checklist for one cleaner (all three flags every time; `p_note` null or blank
clears the note; the note is trimmed). Returns the saved `vetting` object, same keys as in
`list_crew()`. Records who saved it and when.

Errors: `Owners only`; `Not a crew member` (unknown id or not role `crew`);
`Choose yes or no for each check` (a null flag);
`Keep the note to 500 characters or fewer`.

### `owner_set_require_vetting(p_on boolean) returns void` — client, owner

Switches the gate. Errors: `Owners only`; `Choose on or off` (null).

### The gate (only when `require_crew_vetting` is true)

- `accept_job(p_job_id)` by a cleaner who is not cleared raises, code **`CS008`**:
  `Your ID and background checks need to be on file before you can take a clean. Please contact BrightClean.`
- `assign_job(p_job_id, p_crew_id)` to a cleaner who is not cleared raises, code **`CS008`**:
  `This cleaner's ID and background checks are not both on file yet`
  (un-assigning with `p_crew_id = null` is never refused).
- `insured` is information only; it is not part of the gate.
- Cleans a cleaner already holds are **not** taken away when the gate is switched on or when
  their checks are un-ticked; they can still start and finish them. The owner reassigns by hand.
- `list_assignable_crew()` is unchanged (it still lists every active cleaner); use
  `list_crew().members[].vetting.cleared` to mark who can be assigned.

### `job_cleaner_badges(p_job_id uuid) returns jsonb` — client (customer of the job, its cleaner, owner)

`{ "id_checked": true, "background_checked": true, "insured": false, "checked_at": "…" }` for
the cleaner **assigned to that job**. Never the note, never who checked.
Returns **null** (no error) when: the job does not exist, the caller is not the job's
customer / assigned cleaner / the owner, no cleaner is assigned yet, or nothing has been
saved for that cleaner. Show badges only for keys that are `true`.

### Demo / go-live

`reset_demo()` also switches the gate off and removes the demo cleaners' vetting rows.
The first `go_live()` switches the gate off and removes all vetting rows (they go with the
demo accounts) and puts `max_days_ahead` back to 90.

## A2. Card removal

### `pay_clear_card(p_user uuid) returns jsonb` — service

Clears `profiles.card_brand`, `card_last4`, `card_consent_at` for the user and returns

```json
{ "stripe_customer_id": "cus_… or null", "cleared": true, "card_brand": "visa or null", "card_last4": "4242 or null" }
```

`card_brand` / `card_last4` are what was on file before the call; `cleared` is false when
nothing was on file (the call is then a harmless no-op and still returns the customer id, so
a route that died after this call and before the Stripe detach can simply run again).
The Stripe customer id itself is kept (`pay_customer` still returns it).

**Suggested order for the route:** `pay_clear_card` first (it is the only place that can
refuse), then detach the payment method(s) of `stripe_customer_id` in Stripe.

Refusals, all with code **`CS010`** (show the message as it is), checked in this order:

| When | Message |
| --- | --- |
| a payment task of the user is `queued` / `processing`, or a checkout of theirs is `paid` and not yet booked | `A payment is in progress. You can remove your card once it has finished.` |
| a checkout of theirs is `open`, has an intent attached (`stripe_payment_intent_id`, PaymentIntent or SetupIntent) and has not expired: it may be being paid in another tab | `A payment is in progress. Try again in a few minutes.` |
| a payment task is parked (`failed` with unknown outcome) | `We are checking a payment made with this card. You can remove it once that is settled.` |
| a card-mode job of theirs is not finished: any status except `completed` / `cancelled` (so also `touch_up` and `scope_adjustment_pending`) | `You have a clean booked. You can remove your card once it is finished and paid.` |
| a card-mode job of theirs has a balance or visit deposit `due` / `failed` / `checking` | `You have a payment outstanding. You can remove your card once it is paid.` |
| an active plan that is not paused (`subscription_status = 'active'` and not `recurring_paused`) | `Pause your plan before removing your card.` |

Also `Account not found` (no profile for `p_user`; plain P0001).

An open checkout holds the card for at most its 2-hour life (each `pay_prepare_checkout`
renews it); one with no intent yet, an expired one and a `failed` one do not. Known limit: an
intent confirmed in Stripe just before its session expired and finalized only afterwards is
not covered by this rule.

Not reasons to refuse: cleans booked in simulated mode, finished or cancelled payment tasks,
a plan that is paused, anything belonging to another customer. A finally-declined balance
(task `failed`, not unknown) is covered by the "payment outstanding" row through
`jobs.balance_status = 'failed'`.

## A3. Booking horizon

- `rate_card.max_days_ahead integer not null default 90`, 14..365. Readable like the rest of
  the rate card (`select max_days_ahead from rate_card`; the owner form's `select *` has it).
- Owner edit: the existing `save_rate_card(p, p_expected_updated_at)` with
  `p = {"max_days_ahead": 60}`. Errors: `Rate card: max_days_ahead must be between 14 and 365`,
  `Rate card: max_days_ahead must be a whole number`.
- `quote_job(…)` returns one more key, **`max_days_ahead`** (number), next to
  `max_service_miles`, so the wizard has it with every quote. It is not stored in the job's
  quote snapshot.
- **The rule (same everywhere):** the arrival window's start, as a calendar date in
  `America/Detroit`, may be at most `max_days_ahead` days after today's date in
  `America/Detroit`. So the last bookable day is *today + N*, whole day, inclusive.
- Refusal, code **`CS009`**, message `Pick a date within the next N days` (N = the current
  setting), raised by:
  - `confirm_clean(…)` (simulated bookings),
  - `pay_prepare_checkout(…)` (it runs the same booking code),
  - `reschedule_job(p_job_id, p_window, p_end)` — for the customer **and** the owner.
- `pay_finalize_checkout` runs the same check. A checkout that was inside the horizon when it
  was prepared is still inside it minutes later; only an owner lowering `max_days_ahead` in
  between can make it fail, and then the answer is the usual
  `{status: 'quote_changed', reason: 'Pick a date within the next N days'}` with the refund queued.
- The old fixed 120-day limit is gone; the horizon replaces it. Plan visits generated by the
  database are not affected.

## A4. Invite emails

The raw invite token **is** stored (`crew_invites.token`), so the server can build the link
at any time; `invite_crew(p_email, p_full_name)` is unchanged and still returns
`{id, token, email, expires_at}` to the owner.

- `crew_invites.emailed_at timestamptz` (null = never emailed) and
  `crew_invites.email_count integer` (times marked as sent). Owner-readable as before; also in
  `list_crew().invites[].emailed_at`.

### `invite_for_email(p_owner uuid, p_invite_id uuid) returns jsonb` — service

What the route needs to send (or re-send) one invite. `p_owner` is the verified caller.

```json
{ "invite_id": "…", "email": "…", "full_name": "… or null", "token": "…", "expires_at": "…",
  "emailed_at": "… or null", "invited_by_name": "… or null" }
```

Link = `<app origin>/invite/<token>`.
Errors: `Owners only` (`p_owner` is not an owner account); `Invite not found` (unknown,
accepted, revoked or expired); code **`CS011`**
`Too many invite emails. Try again in an hour.` when this owner already had 20 invites
emailed in the last hour, or `This invite has already been emailed 5 times.` (also `CS011`).
The limit is enforced here, in the database, so it holds across serverless instances.
The hourly count is over invites whose `invited_by` is `p_owner` (other than the one being
sent) with `emailed_at` in the last 60 minutes; an invite that was emailed and then replaced
by a re-invite still counts. Calling this function does not count as sending.

### `invite_mark_emailed(p_invite_id uuid) returns void` — service

Call after the mail provider accepted the message. Sets `emailed_at = now()` and counts it.
`Invite not found` for an unknown, accepted or revoked invite.

Suggested route flow after `invite_crew` returned `{id, token, …}` to the owner's request:
`invite_for_email(owner, id)` -> send -> `invite_mark_emailed(id)`; on `CS011` or when no
mail provider is configured, answer truthfully and keep showing the link. "Send again" is the
same three steps with the invite id from `list_crew().invites[]`. Re-inviting an address
(`invite_crew` again) makes a new invite with a new link and `emailed_at` null.

## A5. Saved-card checkout — answer to `polish-pay-needs.md`

Read `/home/claude/wt4-pay/docs/superpowers/specs/polish-pay-needs.md` (commit 8ac50f9); every
point is met, nothing in the checkout functions had to change:

1. `pay_clear_card` is the only gate, a refusal changes nothing (tested: card and consent
   still there after each refusal), refusals are `CS010` with customer wording, it is
   repeatable (`cleared: false`, same `stripe_customer_id`), returns an object, refuses while
   a checkout is `paid` and not booked, keeps the Stripe customer id.
2. `pay_customer(p_user)` is unchanged: `card_brand` / `card_last4` are null after a removal
   and are whatever `pay_finalize_checkout` / `pay_set_card` last wrote otherwise.
3. Paying with the card on file: same session, same intent, same
   `pay_mark_checkout_paid` -> `pay_finalize_checkout`. Tested: with a card on file,
   `pay_prepare_checkout` returns the stored `stripe_customer_id`; finalizing with the same
   brand / last four books, leaves the card label as it was and renews `card_consent_at`.
   While that session is `paid` and not yet booked `pay_clear_card` refuses.

## Privileges (tested)

- client (`authenticated`): `owner_set_crew_vetting`, `owner_set_require_vetting`,
  `job_cleaner_badges`; unchanged grants on `list_crew`, `accept_job`, `assign_job`,
  `reschedule_job`, `confirm_clean`, `quote_job`, `save_rate_card`, `reset_demo`.
- service only: `pay_clear_card`, `invite_for_email`, `invite_mark_emailed`.
- no API role: the renamed inner functions and everything in schema `private`.
- `crew_vetting`: RLS on, select for the owner only, no client writes.

## Changes to existing answers (for whoever has tests on them)

- A window further out than the horizon used to raise `Choose a new arrival window` (fixed 120
  days). It now raises `CS009` `Pick a date within the next N days`, and with the default the
  limit is 90 Detroit calendar days, not 120 x 24 hours. Every other `Choose a new arrival
  window` case (missing, past, infinite, shorter than 1 h, longer than 8 h) is unchanged.
- `list_crew()` has the extra keys shown above; nothing was removed or renamed.
- `quote_job()` has the extra key `max_days_ahead`.
- `tests/pilot-operations.sql`, `tests/pilot-foundation.sql` and `tests/pilot-payments.sql`
  were updated for exactly these three points and the new function allowlists.

## Deviations from the 0.7 spec

1. `owner_crew_vetting()` does not exist: the checklist is in `list_crew()` (the spec allowed either).
2. `pay_clear_card` returns a JSON object (customer id plus what was cleared), not a bare text.
3. `pay_clear_card` also refuses while a balance / visit deposit is still owed on a finished
   card-mode clean, and while a paid checkout is not yet booked.
4. The horizon is counted in Detroit calendar days (not 24-hour periods from now), so the
   calendar's last enabled day and the database agree all day long.
5. `invite_for_email` returns the token (it is stored) and enforces the per-owner rate limit.
6. `crew_invites.email_count` is an extra column (the per-invite limit needs it).
7. `list_assignable_crew()` is not filtered by the gate; `assign_job` refuses with `CS008`.
8. `go_live()` (first run) also puts `max_days_ahead` back to 90; `reset_demo()` leaves the
   demo owner's rate card alone, as it always has.
