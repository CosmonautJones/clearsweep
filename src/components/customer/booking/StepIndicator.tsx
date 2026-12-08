"use client";

import clsx from "clsx";
import { ChevronLeft } from "lucide-react";

/** Gemini-style stepper: back link, "Step n of N · Label", segmented progress. `current` is 0-based. */
export function StepIndicator({
  steps,
  current,
  onBack,
  onJump,
  backLabel,
}: {
  steps: string[];
  current: number;
  onBack: () => void;
  onJump?: (index: number) => void;
  backLabel: string;
}) {
  return (
    <div className="-mx-4 -mt-3 mb-4 border-b border-line bg-card px-4 pb-3 pt-2.5">
      <div className="mb-2 flex items-center justify-between text-xs font-extrabold">
        <button
          type="button"
          onClick={onBack}
          className="-ml-1 flex h-10 items-center gap-0.5 rounded-full pl-1 pr-2.5 text-ink-2 hover:bg-surface-2 hover:text-ink"
        >
          <ChevronLeft className="h-4 w-4" /> {backLabel}
        </button>
        <span className="text-ink">
          Step {current + 1} of {steps.length} · {steps[current]}
        </span>
        <span className="w-14" />
      </div>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
        {steps.map((s, i) =>
          onJump && i < current ? (
            <button
              key={s}
              type="button"
              onClick={() => onJump(i)}
              aria-label={`Jump back to step ${i + 1}: ${s}`}
              title={`Back to ${s}`}
              className="h-2.5 rounded-full bg-brand transition-opacity hover:opacity-80"
            />
          ) : (
            <span
              key={s}
              className={clsx("h-2.5 rounded-full transition-colors duration-300", i <= current ? "bg-brand" : "bg-line")}
            />
          ),
        )}
      </div>
    </div>
  );
}
