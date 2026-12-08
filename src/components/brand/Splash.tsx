"use client";

import { useCallback, useEffect, useState } from "react";
import { BRAND_NAME, SPLASH_MS, SPLASH_SEEN_KEY } from "@/lib/brand";

/** Bubble trail: where each bubble sits along the name (0 to 1), how high, and how big. Fixed, not random,
 *  so the server and the browser draw the same thing. */
const BUBBLES: { at: number; y: number; size: number }[] = [
  { at: 0.04, y: 62, size: 14 },
  { at: 0.11, y: 20, size: 10 },
  { at: 0.18, y: 74, size: 20 },
  { at: 0.26, y: 34, size: 12 },
  { at: 0.33, y: 80, size: 9 },
  { at: 0.41, y: 16, size: 18 },
  { at: 0.48, y: 66, size: 11 },
  { at: 0.56, y: 28, size: 15 },
  { at: 0.63, y: 84, size: 13 },
  { at: 0.71, y: 22, size: 9 },
  { at: 0.78, y: 70, size: 19 },
  { at: 0.86, y: 36, size: 12 },
  { at: 0.93, y: 78, size: 10 },
  { at: 0.99, y: 26, size: 16 },
];

/** Seconds into the splash when the scrubber starts across the name, and how long the pass takes.
 *  Keep in step with the keyframe percentages in src/app/splash.css (24% to 74% of SPLASH_MS). */
const SCRUB_START = (SPLASH_MS / 1000) * 0.24;
const SCRUB_LENGTH = (SPLASH_MS / 1000) * 0.5;

/**
 * Opening animation: on a black screen the scrubber drops in, tilts and scrubs across, and its bubble trail
 * reveals the name in white, then the app opens. Server-rendered and driven by CSS so it starts at first
 * paint; the boot script in the root layout hides it when it shouldn't play (see shouldPlaySplash).
 * A tap, click or key press skips it.
 */
export function Splash() {
  const [state, setState] = useState<"playing" | "closing" | "gone">("playing");

  const finish = useCallback(() => setState("gone"), []);
  const skip = useCallback(() => {
    setState((s) => (s === "playing" ? "closing" : s));
  }, []);

  useEffect(() => {
    if (document.documentElement.dataset.splash !== "play") {
      setState("gone");
      return;
    }
    try {
      sessionStorage.setItem(SPLASH_SEEN_KEY, "1");
    } catch {
      /* private mode: it may play again next load, which is fine */
    }
    // ?splash=at:<seconds> holds the frame on screen for screenshots; any tap or key still closes it.
    const frozen = document.documentElement.dataset.splashFreeze === "1";
    const done = frozen ? undefined : window.setTimeout(finish, SPLASH_MS + 50);
    window.addEventListener("keydown", skip);
    return () => {
      window.clearTimeout(done);
      window.removeEventListener("keydown", skip);
    };
  }, [finish, skip]);

  useEffect(() => {
    if (state !== "closing") return;
    const t = window.setTimeout(finish, 220);
    return () => window.clearTimeout(t);
  }, [state, finish]);

  useEffect(() => {
    if (state !== "gone") return;
    const r = document.documentElement;
    delete r.dataset.splash;
    delete r.dataset.splashFreeze;
    r.style.removeProperty("--cs-splash-t");
  }, [state]);

  if (state === "gone") return null;

  return (
    <div
      className={state === "closing" ? "cs-splash cs-splash-closing" : "cs-splash"}
      aria-hidden="true"
      data-testid="splash"
      onPointerDown={skip}
    >
      <div className="cs-splash-word">
        <span className="cs-splash-text">{BRAND_NAME}</span>
        <span className="cs-splash-bubbles">
          {BUBBLES.map((b, i) => (
            <span
              key={i}
              className="cs-splash-bubble"
              style={
                {
                  left: `${b.at * 100}%`,
                  top: `${b.y}%`,
                  width: b.size,
                  height: b.size,
                  "--d": `${(SCRUB_START + b.at * SCRUB_LENGTH).toFixed(2)}s`,
                } as React.CSSProperties
              }
            />
          ))}
        </span>
        <span className="cs-splash-track">
          <span className="cs-splash-body">
            {/* The scrubber from Travis's logo, drawn by splash.css from public/brand/scrubsite-mark.svg.
                Split into flexible bristles under the ferrule band and the head+band on top so the
                bristles flex against the surface instead of rocking stiffly as one rigid cutout. */}
            <span className="cs-splash-scrubber">
              <span className="cs-splash-bristles" />
              <span className="cs-splash-head" />
            </span>
          </span>
        </span>
      </div>
    </div>
  );
}
