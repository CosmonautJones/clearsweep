// Plain module (no "use client"): the root layout, a Server Component, reads SPLASH_BOOT_SCRIPT as text.

/**
 * The name and colours the opening animation shows. Change BRAND_NAME to swap the name everywhere the
 * splash and the brand mark use it (ScrubSite is the customer-side name chosen on Dec 8; ScrubScene is
 * the company side). The rest of the app still says ClearSweep until the full rename lands.
 */
export const BRAND_NAME = "ScrubSite";

/** Light blue and green, the eco / nature feel asked for on the customer side. */
export const BRAND_COLORS = {
  sky: "#7fd3ff",
  skyDeep: "#2ea7e8",
  leaf: "#5fd38d",
  leafDeep: "#1f9e5a",
  ink: "#000000",
  paper: "#ffffff",
} as const;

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
