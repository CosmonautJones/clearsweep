# Six-month simulation and 0.8.1 checks (2026-12-04)

## What was done

- A simulator (`supabase/sim/`) drove the app's own database functions as the right people, one day
  at a time, for 180 days on the **demo** database (seed 42). It is still there: 604 simulated cleans
  on top of the demo's own 6, 60 customers, 11 cleaners invited (8 joined, 1 deactivated), 21 plan
  members, 3 hubs. `sim.check()`: 36 of 36, no unexpected app errors, 207 expected refusals.
- What it found is in `supabase/sim/FINDINGS.md`; 0.8.1 (PR #17, migration 23) fixes it.
- Do not press **Reset demo data** or run the end-to-end suite while this data is wanted: both
  reset the demo database.

## Checked on the demo site (v0.8.1, Playwright, `tests/live/10-*` and `11-*`)

| Screen | Result |
| --- | --- |
| Owner overview, Pricing, Hubs, Crew | Load with no browser errors |
| Owner Jobs | 1,027 page elements and 5,145 px for the first 30 of 610 (was 14,174 elements, 90,523 px); search by name finds 20; an empty search shows the empty state |
| "More people" in the role menu | Lists 5 simulated cleaners and 6 customers; signing in as each kind works |
| Simulated cleaner (98 cleans done) | Radar, My Jobs and Earnings load; Earnings total $48,022.06 |
| Simulated customer | Home and My Cleans load |

## Checked on the live site (v0.8.1, Stripe test mode, `tests/live/01` to `07`)

| Scenario | Result |
| --- | --- |
| Every screen for customer, cleaner and owner | Loads, shows v0.8.1 |
| Pay the deposit with the card on file, double-tapped | One booking, one charge |
| Cancel 12 days ahead | Full refund, done within seconds |
| Declined card | Message shown, checkout stays open, nothing booked |
| 3-D Secure failed, then completed | Refused, then booked; then cancelled and refunded |
| Update card | Replaced; test customer left on Visa 4242 with no open cleans |

One run of the declined-card step sat on "Processing" for more than 10 seconds straight after the
deploy and the scripted steps after it failed; no charge and no booking resulted. Two reruns
returned the decline in about 3 seconds. Not reproduced since; worth watching.

## Not covered

- A balance that fails after the clean (needs a whole clean run by the cleaner, then a card that
  fails on the second charge). Simulated payments cannot produce it either.
- `tests/e2e/04-owner.spec.ts` "handles a cleaner no-show, then a customer no-show" needs rewriting
  for the 0.8.1 rule (no-shows only once the arrival window has started). It was not run, because
  the end-to-end suite resets the demo database.
- 0.8.1's new rules were exercised on the live site only through the database suites and the review,
  not by hand: double-booking refusal, early no-show refusal, Before-photo requirement.
