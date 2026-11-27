"use client";

import clsx from "clsx";
import { Check } from "lucide-react";

export const WIZARD_STEPS = ["Location & Tier", "Room Photos", "Time & Estimate"] as const;

/** Top progress indicator. `current` is 1-based (1..3). */
export function StepIndicator({ current }: { current: number }) {
  return (
    <div className="mb-4">
      <div className="flex items-center gap-2">
        {WIZARD_STEPS.map((label, i) => {
          const n = i + 1;
          const done = n < current;
          const on = n === current;
          return (
            <div key={label} className="flex flex-1 items-center gap-2">
              <span
                className={clsx(
                  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold transition",
                  done && "bg-brand text-white",
                  on && "bg-ink text-white",
                  !done && !on && "bg-surface-2 text-ink-3",
                )}
              >
                {done ? <Check className="h-4 w-4" /> : n}
              </span>
              {i < WIZARD_STEPS.length - 1 && (
                <span className={clsx("h-1 flex-1 rounded-full", done ? "bg-brand" : "bg-surface-2")} />
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-xs font-semibold text-ink-3">
        Step {current} of {WIZARD_STEPS.length} · <span className="text-ink">{WIZARD_STEPS[current - 1]}</span>
      </p>
    </div>
  );
}
