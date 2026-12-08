# Brand: ScrubSite opening animation and logo

ScrubSite is the current name (chosen at the Dec 8 partner meeting). It is the customer side, in light blue
and green with an eco / nature feel. ScrubScene is the company side. The rest of the app still says
ClearSweep until the full rename.

## Opening animation (1.1.0)

On a black screen the scrubber drops in, tilts to scrub at an angle, and its bubble trail reveals the name
in white. Then the app opens. It runs 3 seconds and a tap, click or key press skips it.

| Where | What |
| --- | --- |
| `src/lib/brand.ts` | `BRAND_NAME` (change it here to swap the name), colours, length, the boot script |
| `src/components/brand/Splash.tsx` | The splash, rendered by the root layout |
| `src/components/brand/ScrubberMark.tsx` | The scrubber character as an SVG component |
| `src/app/splash.css` | The timeline (keyframes) |
| `public/brand/` | The scrubber mark and the logo on black and on white, as SVG |

When it plays:

- Once per browser tab. Reloading in the same tab doesn't replay it.
- Never for automated browsers (Playwright, so the test suites aren't blocked) or when the device asks for
  less motion.
- `?splash=on` always plays it, for recording a walkthrough. `?splash=off` never plays it.
- `?splash=at:1.6` plays it held on that second, for screenshots or a deck. Tap to close it.

Timeline: 0 to 0.55s drop, 0.55 to 0.7s land, 0.7 to 0.9s tilt, 0.9 to 2.16s scrub and reveal, 2.16 to
2.46s hop off, 2.46 to 3s fade to the app.

## Logo art

The files in `public/brand/` are hand-drawn vector placeholders, not final logo art. They were drawn
because the Codex image generation runs on Travis's PCs (Codex CLI through Desktop Commander), and all
three (T-Cache, Forge 01, Travtastic) were offline on Dec 8.

When one is back online, these prompts are the starting point for Codex image generation. Keep the
results as files in `public/brand/` and redraw the chosen one as a clean SVG before it replaces
`ScrubberMark.tsx`, because the splash animates the vector shape.

1. **Scrubber mascot:** "A friendly scrub-brush head character for a home cleaning app called ScrubSite.
   Rounded brush body in light sky blue, a green grip on top with a small two-leaf sprout, white bristles
   underneath, two simple eyes and a small smile. Flat vector style, soft gradients, no text, centred on a
   plain background. Square, 1024 x 1024."
2. **Mascot sheet:** "The same ScrubSite scrubber character from front, three-quarter, side and tilted
   45 degrees while scrubbing, with a short trail of soap bubbles. Flat vector, consistent proportions and
   colours, plain background, no text."
3. **Wordmark lockup:** "The ScrubSite scrubber character tilted to the left beside space for a wordmark,
   with five soap bubbles rising off the bristles. Black background. Leave the right two thirds empty for
   text. Flat vector."
4. **ScrubScene (company side):** "Many small scrub-brush characters in blue and green coming together
   to form a cluster, seen from above, for a cleaning companies platform called ScrubScene. Flat vector,
   no text, plain background."

Every candidate needs a trademark check of its own before it is used in public; see the Dec 8 plan for the
first-look name check.
