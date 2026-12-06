"use client";

import { useCallback, useEffect, useState } from "react";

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
const EVENT = "clearsweep:appearance";
const QUERY = "(prefers-color-scheme: dark)";

export function isColorMode(v: unknown): v is ColorMode {
  return v === "light" || v === "dark" || v === "system";
}

/** Whether the app should be dark for a chosen mode and the device's own setting. */
export function resolveDark(mode: ColorMode, systemDark: boolean): boolean {
  return mode === "dark" || (mode === "system" && systemDark);
}

function systemDark(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.(QUERY).matches;
}

function readMode(): ColorMode {
  try {
    const v = localStorage.getItem(COLOR_MODE_KEY);
    return isColorMode(v) ? v : DEFAULT_COLOR_MODE;
  } catch {
    return DEFAULT_COLOR_MODE;
  }
}

function paint(mode: ColorMode) {
  const dark = resolveDark(mode, systemDark());
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.dataset.appearance = mode;
  root.style.colorScheme = dark ? "dark" : "light";
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { mode, dark } }));
}

export function applyColorMode(mode: ColorMode) {
  try {
    localStorage.setItem(COLOR_MODE_KEY, mode);
  } catch {
    /* private mode etc. */
  }
  paint(mode);
}

/**
 * Inline script run before first paint (with the brand-colour boot script) so a dark page never flashes white.
 * `?appearance=dark|light|system` presets it, like `?theme=`.
 */
export const COLOR_MODE_BOOT_SCRIPT = `(function(){try{var K="${COLOR_MODE_KEY}";var q=new URLSearchParams(location.search).get("appearance");var ok=function(v){return v==="light"||v==="dark"||v==="system"};if(ok(q))localStorage.setItem(K,q);var m=localStorage.getItem(K);if(!ok(m))m="${DEFAULT_COLOR_MODE}";var d=m==="dark"||(m==="system"&&window.matchMedia&&window.matchMedia("${QUERY}").matches);var r=document.documentElement;if(d)r.classList.add("dark");r.dataset.appearance=m;r.style.colorScheme=d?"dark":"light";}catch(e){}})();`;

/** The chosen mode, whether the app is dark right now, and a setter. Follows the device live while on "system". */
export function useColorScheme() {
  const [mode, setModeState] = useState<ColorMode>(DEFAULT_COLOR_MODE);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    setModeState(readMode());
    setDark(document.documentElement.classList.contains("dark"));
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ mode: ColorMode; dark: boolean }>).detail;
      setModeState(d.mode);
      setDark(d.dark);
    };
    window.addEventListener(EVENT, on);
    // Keep following the device while on "system" (e.g. a phone that turns dark at sunset).
    const mq = window.matchMedia?.(QUERY);
    const onSystem = () => {
      if (readMode() === "system") paint("system");
    };
    mq?.addEventListener?.("change", onSystem);
    return () => {
      window.removeEventListener(EVENT, on);
      mq?.removeEventListener?.("change", onSystem);
    };
  }, []);

  const setMode = useCallback((m: ColorMode) => applyColorMode(m), []);
  return { mode, dark, setMode, modes: COLOR_MODES };
}
