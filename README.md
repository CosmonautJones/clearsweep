# ClearSweep

ClearSweep is BrightClean’s mobile-first home-cleaning demo. Customers book against an itemized quote and approve before-and-after photos. Crews accept nearby work and document each room. Owners manage dispatch hubs, pricing, and jobs.

## Run locally

Use Node 22 or newer and a dedicated Supabase demo project.

1. Install dependencies with `npm ci`.
2. Apply the migrations in `supabase/migrations` in order. They include shared demo accounts and seeded jobs. See [database setup](supabase/README.md).
3. Create `.env.local` at the project root with your project’s public browser credentials.

   ```dotenv
   NEXT_PUBLIC_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=YOUR_PUBLIC_ANON_KEY
   ```

4. Run `npm run dev` and open [localhost:3000](http://localhost:3000).

## Try a complete clean

Choose **Try a first clean** to enter as Sam. Book a baseline, choose an optional plan, add a room and use a sample photo. Drafts survive a reload in the same tab. After confirming the simulated deposit, the tracker includes an arrival-window calendar download.

Enter as **Cleaning Crew** in another browser profile or device. Accept Sam’s job, start it, capture room evidence or use **Fast-Verify**, and submit the walk-through. Back as Sam, approve the photos or request a touch-up. Approval records the balance and activates the selected plan. The **Business Owner** view shows the job and its pricing.

All accounts and test payments are shared demo data. Sample photos are included for every room type. Uploaded photos have public links. Arrival windows use Michigan local time.

## AI assistants

Customers' AI assistants can price a clean, see open times and make a booking link through `/api/mcp` (MCP)
or `/api/assistant/v1/` (JSON, see `openapi.json`); `/llms.txt` explains it. The customer still books and pays
the deposit in the app. See [docs/assistants/booking-door.md](docs/assistants/booking-door.md).

## Releases

Every version is listed in [CHANGELOG.md](CHANGELOG.md). Changes made to the live site (migrations,
settings, deploys) are logged in [docs/ops/live-log.md](docs/ops/live-log.md), and review and test
results are in [docs/qa/](docs/qa/).

## Verify

- `npm test` runs the unit tests.
- `npm run test:browser` exercises draft recovery, a lost checkout response and calendar export. Start the app on port 3000 with a local, migrated Supabase demo instance first. Install Chromium once with `npx playwright install chromium`. The test resets the local demo accounts.
- `npm run test:e2e` clicks through the public demo (https://clearsweep.vercel.app, or `E2E_BASE_URL`) as Sam, Alex, Jordan and the owner on a 390×844 touch viewport. It resets the shared demo data before every spec file and again at the end, runs serially, and writes an HTML report to `playwright-report/`. The `E2E (live demo)` workflow runs it nightly and on demand, never on push. Findings are logged in `docs/qa/`.
- `npm run lint` checks the codebase.
- `npm run build` type-checks and builds the production app.
- `psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/booking-workflow.sql` tests checkout retries, quote changes, walkthroughs, plan activation, refunds and reset isolation on a migrated disposable database. The test rolls back its changes.
- `psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/assistant-door.sql` checks the AI assistant door's database functions (1.10.0): anyone can call them, they return no addresses or payouts, and their prices match the booking screen's. It rolls back.
- `psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/overview-totals.sql` checks that the owner overview's running totals (1.9.1) match a full recount after adding, changing, moving and deleting cleans and payments and switching a clean's payments mode. It rolls back too.

Apply all three November 28 migrations before deploying the v0.3 frontend. They add confirmed booking and cancellation, version-checked rate changes, and the first-time customer account. Publish the frontend immediately after the migrations. Users with an older tab open must refresh before booking, cancelling, or saving rates.

Apply `20261130000017_pilot_operations.sql` and `20261130000018_pilot_operations_fixes.sql` together before deploying the v0.5.1 frontend; `tests/pilot-operations.sql` covers both. Three pg_cron jobs run in the database, all in UTC:

| Job | Schedule (UTC) | What it does |
|---|---|---|
| `clearsweep-recurring` | `0 15 * * *` | Books plan members' next visits once a day at 10 AM (EST) or 11 AM (EDT) Detroit time. The owner can also run it from the overview. |
| `clearsweep-notify-due` | `*/10 * * * *` | Review and visit reminders. |
| `clearsweep-notify-flush` | `*/5 * * * *` | Retries push and email that are still waiting. |

Web push is only ever sent to Chrome/Android (`fcm.googleapis.com`), Firefox (`updates.push.services.mozilla.com`), Safari (`*.push.apple.com`) and Edge (`*.notify.windows.com`) endpoints.
