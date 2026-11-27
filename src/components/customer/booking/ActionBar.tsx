"use client";

import { useEffect, useRef } from "react";

/**
 * Sticky bottom action bar that floats above the ~64px bottom nav.
 * Render a spacer (`<ActionBarSpacer />`) at the end of the page so content isn't hidden.
 * Publishes its live height as `--cs-bar-h` so floating buttons (chat) can sit just above it, whatever its content.
 */
export function ActionBar({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--cs-bar-h", `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty("--cs-bar-h");
    };
  }, []);
  return (
    <div
      ref={ref}
      className="fixed inset-x-0 bottom-[calc(64px+env(safe-area-inset-bottom))] z-[400] mx-auto w-full max-w-md border-t border-line bg-white/95 px-4 pb-3 pt-2.5 backdrop-blur"
    >
      {hint && <div className="mb-2 text-center text-xs font-medium text-ink-3">{hint}</div>}
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

export function ActionBarSpacer() {
  return <div aria-hidden className="h-24" />;
}
