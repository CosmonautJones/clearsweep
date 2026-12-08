// Plain module (no "use client"): the root layout, a Server Component, reads SPLASH_BOOT_SCRIPT as text.

/**
 * The name and colours the opening animation shows. Change BRAND_NAME to swap the name everywhere the
 * splash and the brand mark use it (ScrubSite is the customer-side name chosen on Dec 8; ScrubScene is
 * the company side). The rest of the app still says ClearSweep until the full rename lands.
 */
export const BRAND_NAME = "ScrubSite";

/** Colours sampled from Travis's ScrubSite logo (Dec 8): blue head, light green band, pale-blue bristles,
 *  dark green outline and lettering, cream background. */
export const BRAND_COLORS = {
  sky: "#3ec0fc",
  bristle: "#ceeefe",
  leaf: "#cbfbc7",
  leafBright: "#a6ec78",
  forest: "#0a3a1c",
  cream: "#fdf4e5",
} as const;

/** The smiling scrubber character, cut out of the logo. SVG for the splash, a small PNG for headers. */
export const BRAND_MARK_SVG = "/brand/scrubsite-mark.svg";
export const BRAND_MARK_PNG = "/brand/scrubsite-mark-192.png";
/** Width over height of the scrubber character (886 x 794 in the cut-out). */
export const BRAND_MARK_RATIO = 886 / 794;

/** Set for the rest of the browser tab once the splash has played, so it plays once per visit. */
export const SPLASH_SEEN_KEY = "clearsweep.splashSeen";

/** How long the whole opening runs, in milliseconds (drop, scrub, reveal, fade out). */
export const SPLASH_MS = 3000;

/** `?splash=` values: on, off, or at:<seconds> (play and hold on that moment, for screenshots). */
export type SplashParam = string | null;

/** The moment `?splash=at:1.4` holds the animation on, in seconds, or null. */
export function splashFreezeAt(param: SplashParam): number | null {
  const m = /^at:(\d+(?:\.\d+)?)$/.exec(param ?? "");
  return m ? Math.min(Number(m[1]), SPLASH_MS / 1000) : null;
}

/**
 * Whether the splash should play. `?splash=on` always plays it (handy for recording a walkthrough),
 * `?splash=at:1.4` plays it held on that second (for screenshots), `?splash=off` never plays it. Otherwise it plays once per tab, and never for automated browsers (tests)
 * or for people who ask their device for less motion.
 */
export function shouldPlaySplash(opts: {
  param: SplashParam;
  seen: boolean;
  automated: boolean;
  reducedMotion: boolean;
}): boolean {
  if (opts.param === "on" || splashFreezeAt(opts.param) !== null) return true;
  if (opts.param === "off") return false;
  return !opts.seen && !opts.automated && !opts.reducedMotion;
}

/**
 * Inline script run before first paint. It hides the server-rendered splash (data-splash="skip" on <html>)
 * when it shouldn't play, so a returning visitor never sees a black frame. Mirrors shouldPlaySplash.
 */
export const SPLASH_BOOT_SCRIPT = `(function(){try{var r=document.documentElement;var p=new URLSearchParams(location.search).get("splash");var seen=false;try{seen=sessionStorage.getItem("${SPLASH_SEEN_KEY}")==="1"}catch(e){}var auto=!!navigator.webdriver;var rm=!!(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches);var at=/^at:(\\d+(?:\\.\\d+)?)$/.exec(p||"");var play=(p==="on"||at)?true:p==="off"?false:(!seen&&!auto&&!rm);r.dataset.splash=play?"play":"skip";if(at){r.dataset.splashFreeze="1";r.style.setProperty("--cs-splash-t",Math.min(+at[1],${SPLASH_MS / 1000})+"s")}}catch(e){document.documentElement.dataset.splash="skip"}})();`;
