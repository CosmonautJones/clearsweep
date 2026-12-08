# Brand: ScrubSite opening animation and logo

ScrubSite is the current name (chosen at the Dec 8 partner meeting). It is the customer side, in light blue
and green with an eco / nature feel. ScrubScene is the company side.

## Opening animation (1.1.0, mascot from 1.2.0)

On a black screen the scrubber drops in, tilts to scrub at an angle, and its bubble trail reveals the name
in white. Then the app opens. It runs 3 seconds and a tap, click or key press skips it.

| Where | What |
| --- | --- |
| `src/lib/brand.ts` | `BRAND_NAME` (change it here to swap the name), colours, length, the boot script |
| `src/components/brand/Splash.tsx` | The splash, rendered by the root layout |
| `src/components/brand/BrandMark.tsx` | The small mascot mark used in the header, sign-in and home page |
| `src/app/splash.css` | The timeline (keyframes) |
| `public/brand/` | The mascot, the full logo and the wordmark (SVG and PNG) |

When it plays:

- Once per browser tab. Reloading in the same tab doesn't replay it.
- Never for automated browsers (Playwright, so the test suites aren't blocked) or when the device asks for
  less motion.
- `?splash=on` always plays it, for recording a walkthrough. `?splash=off` never plays it.
- `?splash=at:1.6` plays it held on that second, for screenshots or a deck. Tap to close it.

Timeline: 0 to 0.55s drop, 0.55 to 0.7s land, 0.7 to 0.9s tilt, 0.9 to 2.16s scrub and reveal, 2.16 to
2.46s hop off, 2.46 to 3s fade to the app.

## Logo art (1.2.0)

The art is Travis's ScrubSite logo (shared Dec 8): a smiling sky-blue scrubber with a pale green band and
white-blue bristles, the "ScrubSite" wordmark in dark green, a green brush stroke and leaves, on cream.
The original is kept outside the repo, in the project's shared files under `clearsweep/brand/`, next to
transparent cut-outs of each part.

| File | What it is | Used for |
| --- | --- | --- |
| `public/brand/scrubsite-mark.svg` | The mascot alone, traced to vector, transparent | The opening animation (CSS background, loaded only when the splash plays) |
| `public/brand/scrubsite-mark-192.png` | The mascot alone, 192 px tall, transparent | `BrandMark` in the header, sign-in and home page |
| `public/brand/scrubsite-logo.svg`, `scrubsite-logo-600.png` | The full logo, transparent | Decks, the demo, future landing pages |
| `public/brand/scrubsite-wordmark.svg` | The wordmark alone | Places where the mascot already shows |
| `public/icons/icon-192.png`, `icon-512.png` | Mascot on a cream rounded tile | Install icon |
| `public/icons/icon-maskable-512.png` | Mascot at 60 % on a full cream square | Android icon (safe zone for round masks) |
| `public/icons/apple-touch-icon.png` | 180 px, cream tile | iPhone home screen |
| `public/icons/icon.svg`, `src/app/favicon.ico` | Mascot (favicon at 16, 32, 48 and 64 px) | Browser tab |

Colours, from the logo (`BRAND_COLORS` in `src/lib/brand.ts`): sky `#3ec0fc`, bristle `#ceeefe`, leaf
`#cbfbc7`, bright leaf `#a6ec78`, forest outline `#0a3a1c`, cream `#fdf4e5`.

How the files were made: the cream background was keyed out with soft edges, the mascot was separated
from the brush stroke and wordmark, and each part was traced to SVG with vtracer. The small sizes use only
the mascot, because the wordmark can't be read below about 64 px.

The full rename landed in 1.3.0: the app's name text, the install name and the browser theme colour (sky
blue) are ScrubSite, and `public/brand/scrubsite-og.png` is the link preview. The buttons inside the app keep
their colours for now. Every logo needs a trademark check of its own before it is used in public; see the
Dec 8 plan for the first-look name check.
