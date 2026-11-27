"use client";

/**
 * Sticky bottom action bar that floats above the ~64px bottom nav.
 * Render a spacer (`<ActionBarSpacer />`) at the end of the page so content isn't hidden.
 */
export function ActionBar({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="fixed inset-x-0 bottom-[calc(64px+env(safe-area-inset-bottom))] z-[400] mx-auto w-full max-w-md border-t border-line bg-white/95 px-4 pb-3 pt-2.5 backdrop-blur">
      {hint && <div className="mb-2 text-center text-xs font-medium text-ink-3">{hint}</div>}
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

export function ActionBarSpacer() {
  return <div aria-hidden className="h-24" />;
}
