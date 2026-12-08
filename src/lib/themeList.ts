// Plain module (no "use client"): the root layout, a Server Component, reads THEME_BOOT_SCRIPT as text.
// Importing it from a "use client" file would hand the server a client reference instead of the string.

/**
 * Swappable color themes. Every brand-colored UI element reads CSS variables
 * (--brand, --brand-dark, --brand-soft); switching a theme just rewrites them.
 * Add a theme here and it shows up in the Demo menu picker automatically.
 */
export interface Theme {
  id: string;
  label: string;
  brand: string;
  brandDark: string;
  brandSoft: string;
}

export const THEMES: Theme[] = [
  // ScrubSite Blue: the logo's blue, deepened so white button text stays readable (4.8:1).
  { id: "scrubsite", label: "ScrubSite Blue", brand: "#0878b8", brandDark: "#065e91", brandSoft: "#e2f4fd" },
  { id: "dasher", label: "Dasher Red", brand: "#eb1700", brandDark: "#c41300", brandSoft: "#ffe8e3" },
  { id: "fresh", label: "Fresh Green", brand: "#0a8f6a", brandDark: "#07704f", brandSoft: "#dcf5ec" },
  { id: "ocean", label: "Ocean Blue", brand: "#1463ff", brandDark: "#0b4fd6", brandSoft: "#e3ecff" },
  { id: "grape", label: "Grape", brand: "#7c3aed", brandDark: "#6025c9", brandSoft: "#efe7ff" },
  { id: "graphite", label: "Graphite", brand: "#18181b", brandDark: "#000000", brandSoft: "#ececee" },
];

export const DEFAULT_THEME = "scrubsite";
export const THEME_KEY = "scrubsite.theme";
const KEY = THEME_KEY;

/**
 * Inline <head> script: applies the saved theme (or ?theme=<id>) before first paint
 * so there's no flash of the default color.
 */
export const THEME_BOOT_SCRIPT = `(function(){try{var T=${JSON.stringify(
  Object.fromEntries(THEMES.map((t) => [t.id, [t.brand, t.brandDark, t.brandSoft]])),
)};var q=new URLSearchParams(location.search).get("theme");var id=(q&&T[q])?q:(localStorage.getItem("${KEY}")||"${DEFAULT_THEME}");if(q&&T[q])localStorage.setItem("${KEY}",q);var v=T[id]||T["${DEFAULT_THEME}"];var s=document.documentElement.style;s.setProperty("--brand",v[0]);s.setProperty("--brand-dark",v[1]);s.setProperty("--brand-soft",v[2]);document.documentElement.dataset.theme=id;}catch(e){}})();`;
