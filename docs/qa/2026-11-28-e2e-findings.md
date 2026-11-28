# End-to-end findings: live demo, 2026-11-28

Target: https://clearsweep.vercel.app (v0.5.1, demo mode), driven by `npm run test:e2e`
(`tests/e2e/`, Chromium, 390×844 touch viewport, America/Detroit).
Checked against `docs/superpowers/specs/2026-11-28-clearsweep-pilot-design.md` and
`…-pilot-phase2.md`.

## Result

**No defect found.** Every rule the suite checks behaves as the specs say, so no test is marked
`test.fail()` and none is skipped. Every failure seen while writing the suite was traced to the
test, not the app (wrong locator, wrong assumed wording, tests cancelling each other's jobs), and
was fixed in the test without loosening what it asserts.

Three full runs in a row on 2026-11-28 (16:29–16:42 ET), each 41 tests plus the closing reset:

| Run | Passed | Failed | Retried | Time |
| --- | --- | --- | --- | --- |
| 1 | 42 | 0 | 0 | 4.3 min |
| 2 | 42 | 0 | 0 | 4.5 min |
| 3 | 42 | 0 | 0 | 3.6 min |

The four items below are **observations**: things a tester notices that no spec rule covers, so
they are not failures and have no `test.fail()` case. They are listed so the owner can decide.
Screenshots are in `docs/qa/screenshots/2026-11-28-e2e/`.

## Observations

**All four are fixed in v0.5.2** (after this suite's first runs, which were against v0.5.1):
O1 the status line clears when the next action opens; O2 the reschedule picker starts empty when
the booked time isn't bookable, and picking a day no longer picks a window for you; O3 "Save
rates" stays enabled and names the invalid field, and invalid inputs carry `aria-invalid`; O4
radar offer cards are labelled groups. `04-owner.spec.ts` covers O2 and O3.

### O1. Owner job sheet keeps the previous action's status line after the next action

- Steps: Owner → Jobs → open an open clean → Assign a cleaner → Jordan → Cancel this clean →
  Refund the deposit → Cancel & refund → Done.
- Expected: the green status line describes the latest action, or goes away.
- Actual: the cancelled clean's sheet still reads "Jordan Lee is now assigned and has been
  told." The same happens with "Marked as a no-show. Jordan Lee is off this clean and it's open
  again." after a later cancellation. It clears when the sheet is closed and reopened.
- Screenshot: `docs/qa/screenshots/2026-11-28-e2e/o1-stale-status-after-cancel.png`
- Likely file: `src/components/owner/ManageClean.tsx` (the status message is set per action and
  never cleared by the cancel path, whose result is shown in `OwnerCancelSheet`).
- Severity: low (cosmetic, briefly misleading).

### O2. Reschedule sheet opens with a new time already chosen when the booked slot isn't on the picker

- Steps: Owner → Jobs → Maria Chen (seeded 10:00 AM–3:00 PM window, which is not one of the four
  arrival windows) → Reschedule.
- Expected: nothing is preselected until the owner picks a day and window, as when the booked
  slot is on the picker ("Pick a different time", disabled).
- Actual: the first bookable slot (often today's next window) is preselected, "New time: …" is
  shown and "Save new time" is enabled, so one tap moves the clean to a time nobody chose.
  The same fallback applies to a clean whose window has already passed.
- Screenshot: `docs/qa/screenshots/2026-11-28-e2e/o2-reschedule-preselected.png`
- Likely file: `src/lib/ops.ts` (`initialSlot` falls back to the first open window);
  `src/components/schedule/RescheduleSheet.tsx`.
- Severity: low to medium. Only seeded jobs have off-grid windows today, but a passed window is
  an ordinary case for the owner.

### O3. Rate card: an invalid value disables Save without saying why

- Steps: Owner → Pricing → set "Deposit at booking" to 150.
- Expected: a message naming the problem. The form has one ("Fix the highlighted fields first").
- Actual: the field gets a red border and "Save rates" is disabled; no text appears, the input
  has no `aria-invalid`, and the message can never show because Save is disabled whenever a
  field is invalid. (A value the form accepts but the database refuses, e.g. Heavy × 9, does show
  the server's message; the suite covers that.)
- Screenshot: `docs/qa/screenshots/2026-11-28-e2e/o3-rate-invalid-no-message.png` (the save bar
  with "Save rates" greyed out and no message; the edited field is further down the page).
- Likely file: `src/components/owner/RateCardForm.tsx` (`disabled={… || !!invalid.size}` makes
  the `invalid.size` branch in `save` unreachable); `NumField` in `src/components/owner/OwnerUI.tsx`.
- Severity: low (usability and accessibility).

### O4. Radar offer cards are clickable `div`s with no role or accessible name

- Steps: Cleaning Crew → Radar, inspect an offer card.
- Expected: each offer is reachable and nameable by assistive technology (and by tests).
- Actual: the card is a `<div onClick>` without `role`, `tabindex` or a label. The buttons inside
  it ("Details", "Accept · $…") are fine, but nothing ties them to a customer, so with four
  offers there are four identical "Details" buttons.
- Screenshot: none (markup only).
- Likely file: `src/components/crew/RadarJobCard.tsx`.
- Severity: low (accessibility). The suite scopes to a card through its existing `data-job-id`
  attribute; see "Locators" below.

## Things the suite could not do, and why

- **Reassign to a different cleaner.** The demo has one cleaner (Jordan). The suite checks the
  reassign picker (Jordan marked "Assigned now" and not selectable, nobody else listed) and
  unassign; moving a clean from one cleaner to another needs a second crew account, which means
  creating an account.
- **"Schedule recurring visits now" creating a visit.** Whether one is due depends on the date:
  right after a reset Alex's next visit falls outside the 14-day booking horizon. The suite
  checks that the owner gets a count or "No visits are due in the next 14 days.", and that a
  second run books nothing.

## Locators

No `data-testid` was added. The suite runs against the deployed build, so an attribute added in
this branch would not exist there until the next deploy. Everything is found by role, label or
visible text, with three structural exceptions where the app gives no accessible name:

- Radar offer cards: `[data-job-id]` (already in `RadarJobCard.tsx`), filtered by the customer's
  first name (`offerCard` in `tests/e2e/support/app.ts`).
- Total / Deposit / Balance tiles on the tracker: the label's next sibling (`tile`).
- A room's block in the walk-through: the innermost `div` holding the room name and its
  "Looks great" button (`walkThroughRoom`).

If test ids are wanted later, those three are the places: `RadarJobCard`, the summary tiles in
`src/app/customer/jobs/[id]/page.tsx`, and the room rows in
`src/components/customer/tracker/WalkThrough.tsx`.
