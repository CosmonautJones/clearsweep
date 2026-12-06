"use client";

import { useCallback, useEffect, useState } from "react";
import { COLOR_MODES, COLOR_MODE_EVENT as EVENT, COLOR_MODE_KEY, COLOR_MODE_QUERY as QUERY, DEFAULT_COLOR_MODE, isColorMode, resolveDark, type ColorMode } from "./colorMode";

export * from "./colorMode";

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
