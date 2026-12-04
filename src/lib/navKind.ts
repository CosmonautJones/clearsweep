// Tells a screen whether it was reached with Back / Forward (or a reload) rather than a fresh
// navigation, so a long list can put the reader back where they were. Imported by the owner layout
// so the listener exists before the first Back.

let popAt = 0;
let initial = false;

if (typeof window !== "undefined") {
  // Capture phase, so it runs before the router's own listener. The router can still start drawing
  // the destination before `popstate` arrives, which is why screens ask from an effect, not while rendering.
  window.addEventListener(
    "popstate",
    () => {
      popAt = Date.now();
    },
    true,
  );
  // Where the browser has the Navigation API, a traversal is known even earlier.
  try {
    const nav = (window as unknown as { navigation?: { addEventListener?: (type: string, fn: (e: { navigationType?: string }) => void) => void } }).navigation;
    nav?.addEventListener?.("navigate", (e) => {
      if (e.navigationType === "traverse") popAt = Date.now();
    });
  } catch {
    // popstate alone is enough.
  }
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    initial = nav?.type === "back_forward" || nav?.type === "reload";
  } catch {
    initial = false;
  }
  // Following a link is a new visit: whatever Back or the reload meant no longer applies.
  const push = window.history.pushState;
  window.history.pushState = function (...args: Parameters<History["pushState"]>) {
    popAt = 0;
    initial = false;
    return push.apply(this, args);
  };
}

/**
 * True when the screen calling it is being shown because of Back / Forward or a reload. A screen
 * appears within a moment of the `popstate` that leads to it; anything later is a new visit.
 * Call it from an effect (after the screen is on the page), not during render: the router may begin
 * rendering the destination before the browser has announced the traversal. Safe to ask twice.
 */
export function arrivedByHistory(now = Date.now()): boolean {
  return initial || now - popAt < 1500;
}

interface Saved {
  key: string;
  count: number;
  y: number;
}

/** Remember how far a list was loaded and scrolled, per browser tab. */
export function saveListPosition(name: string, value: Saved) {
  try {
    sessionStorage.setItem(`cs:list:${name}`, JSON.stringify(value));
  } catch {
    // Private mode / storage full: the list simply starts at the top next time.
  }
}

export function readListPosition(name: string, key: string): Saved | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(`cs:list:${name}`) ?? "null") as Saved | null;
    return v && v.key === key && Number.isFinite(v.count) && Number.isFinite(v.y) ? v : null;
  } catch {
    return null;
  }
}
