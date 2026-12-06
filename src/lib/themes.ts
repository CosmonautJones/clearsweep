"use client";

import { useCallback, useEffect, useState } from "react";

import { DEFAULT_THEME, THEMES, THEME_KEY as KEY } from "./themeList";

export { DEFAULT_THEME, THEMES, THEME_BOOT_SCRIPT, type Theme } from "./themeList";

export function applyTheme(id: string) {
  const t = THEMES.find((x) => x.id === id) ?? THEMES[0];
  const s = document.documentElement.style;
  s.setProperty("--brand", t.brand);
  s.setProperty("--brand-dark", t.brandDark);
  s.setProperty("--brand-soft", t.brandSoft);
  document.documentElement.dataset.theme = t.id;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t.brand);
  try {
    localStorage.setItem(KEY, t.id);
  } catch {
    /* private mode etc. */
  }
  window.dispatchEvent(new CustomEvent("clearsweep:theme", { detail: t.id }));
}

export function useTheme() {
  const [theme, setTheme] = useState<string>(DEFAULT_THEME);
  useEffect(() => {
    setTheme(document.documentElement.dataset.theme || DEFAULT_THEME);
    const on = (e: Event) => setTheme((e as CustomEvent<string>).detail);
    window.addEventListener("clearsweep:theme", on);
    return () => window.removeEventListener("clearsweep:theme", on);
  }, []);
  const set = useCallback((id: string) => applyTheme(id), []);
  return { theme, setTheme: set, themes: THEMES };
}
