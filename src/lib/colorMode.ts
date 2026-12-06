// Plain module (no "use client"): the root layout, a Server Component, reads COLOR_MODE_BOOT_SCRIPT as text.

/**
 * Light / dark appearance. Separate from the brand colour (src/lib/themes.ts): any brand colour works in
 * either appearance. "system" follows the phone or computer setting and is the default.
 *
 * Dark mode is the `dark` class on <html>. Every app colour is a token in globals.css that the class
 * swaps (surfaces, text, lines, the brand tints and the status tints), so components don't need `dark:`.
 */
export type ColorMode = "light" | "dark" | "system";

export const COLOR_MODES: { id: ColorMode; label: string }[] = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "system", label: "System" },
];

export const DEFAULT_COLOR_MODE: ColorMode = "system";
export const COLOR_MODE_KEY = "clearsweep.appearance";
export const COLOR_MODE_EVENT = "clearsweep:appearance";
export const COLOR_MODE_QUERY = "(prefers-color-scheme: dark)";
const QUERY = COLOR_MODE_QUERY;

export function isColorMode(v: unknown): v is ColorMode {
  return v === "light" || v === "dark" || v === "system";
}

/** Whether the app should be dark for a chosen mode and the device's own setting. */
export function resolveDark(mode: ColorMode, systemDark: boolean): boolean {
  return mode === "dark" || (mode === "system" && systemDark);
}

/**
 * Inline script run before first paint (with the brand-colour boot script) so a dark page never flashes white.
 * `?appearance=dark|light|system` presets it, like `?theme=`.
 */
export const COLOR_MODE_BOOT_SCRIPT = `(function(){try{var K="${COLOR_MODE_KEY}";var q=new URLSearchParams(location.search).get("appearance");var ok=function(v){return v==="light"||v==="dark"||v==="system"};if(ok(q))localStorage.setItem(K,q);var m=localStorage.getItem(K);if(!ok(m))m="${DEFAULT_COLOR_MODE}";var d=m==="dark"||(m==="system"&&window.matchMedia&&window.matchMedia("${QUERY}").matches);var r=document.documentElement;if(d)r.classList.add("dark");r.dataset.appearance=m;r.style.colorScheme=d?"dark":"light";}catch(e){}})();`;
