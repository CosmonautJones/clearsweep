# Demo walkthrough video

A captioned, phone-framed walkthrough of the app for pitches (Ann Arbor SPARK and similar).
It is recorded by Playwright against the **public demo** (https://clearsweep.vercel.app and its
demo database), never the live site, and it uses only the seeded demo seats.

## What it shows

1. **Customer books** (Sam): landing page, a first deep clean, rooms and photos, a day and time,
   the deposit, then the tracker looking for a cleaner.
2. **Cleaner works** (Jordan): offers nearby, accepting Sam's clean, then working another job room by
   room with Fast-Verify photos and submitting the walk-through.
3. **Customer approves** (Alex): reviewing the room-by-room walk-through, approving, paying the
   balance and rating.
4. **Company runs the hub** (Owner): the overview, demand map, next-hub suggestion, hubs, crew,
   pricing and one clean's controls.

The demo data is reset before and after, through the Demo menu.

## Branding

The app carries the ScrubSite name and colours itself (from 1.1.0), so the recorder shows pages as
they are. For a demo still on an older build, `BRAND_OVERLAY=1` re-applies the name and colours on
screen only, with a small script injected into the recorded pages (`tests/demo/director.ts`).
The outro says the figures are simulated demo data and all fees are placeholders.

## How to make it

- **On GitHub (usual way):** Actions → "Demo walkthrough video" → Run workflow. It also runs when the
  recorder changes on a `demo/**` branch. The video, captions (`.srt`) and raw takes are uploaded as
  an artifact and force-pushed to the `media/demo-walkthrough` branch.
- **On a computer:** `npm run demo:record` (needs Playwright's Chromium), then
  `npm run demo:compose -- --version 1.9.2 --logo public/brand/scrubsite-logo-600.png` (needs ffmpeg with libass, Python 3 with Pillow and the
  Inter font). Output goes to `demo-output/`.

The workflow uses `public/brand/scrubsite-logo-600.png` for the title cards; `--logo` takes any square PNG.

## Files

- `tests/demo/director.ts`: phone-sized recording contexts, captions cues, taps and smooth scrolling.
- `tests/demo/walkthrough.spec.ts`: the four segments.
- `scripts/demo/compose_walkthrough.py`: intro, captions beside the phone, section chips, outro.
- `.github/workflows/demo-walkthrough.yml`: records and composes on GitHub.
