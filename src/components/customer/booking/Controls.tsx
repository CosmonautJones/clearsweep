"use client";

import clsx from "clsx";
import { Check, Minus, Plus } from "lucide-react";

/** Big −/+ stepper (bedrooms, bathrooms). */
export function NumberStepper({
  label,
  value,
  onChange,
  min = 0,
  max = 20,
  step = 1,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  const set = (v: number) => onChange(Math.min(max, Math.max(min, Math.round(v * 2) / 2)));
  return (
    <div className="rounded-2xl border border-line bg-white p-3">
      <p className="text-xs font-bold uppercase tracking-wider text-ink-3">{label}</p>
      <div className="mt-1.5 flex items-center justify-between">
        <button
          type="button"
          aria-label={`Fewer ${label.toLowerCase()}`}
          disabled={value <= min}
          onClick={() => set(value - step)}
          className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-ink active:scale-95 disabled:opacity-40"
        >
          <Minus className="h-4 w-4" />
        </button>
        <span className="text-2xl font-extrabold tabular-nums">{value}</span>
        <button
          type="button"
          aria-label={`More ${label.toLowerCase()}`}
          disabled={value >= max}
          onClick={() => set(value + step)}
          className="flex h-10 w-10 items-center justify-center rounded-full bg-ink text-white active:scale-95 disabled:opacity-40"
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

/** Selectable chip (multi-select friendly). */
export function Chip({
  on,
  onClick,
  children,
  className,
}: {
  on: boolean;
  onClick: () => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={clsx(
        "flex h-10 items-center gap-1.5 rounded-full border-2 px-3.5 text-sm font-bold transition active:scale-95",
        on ? "border-brand bg-brand-soft text-brand-dark" : "border-line bg-white text-ink-2 hover:border-ink-3",
        className,
      )}
    >
      {on && <Check className="h-3.5 w-3.5" />}
      {children}
    </button>
  );
}

/** Round radio dot used on selectable cards. */
export function RadioDot({ on }: { on: boolean }) {
  return (
    <span
      className={clsx(
        "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 transition",
        on ? "border-brand bg-brand text-white" : "border-line bg-white",
      )}
    >
      {on && <Check className="h-4 w-4" />}
    </span>
  );
}

export function FieldLabel({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between gap-2">
      <p className="text-sm font-extrabold">{children}</p>
      {hint && <p className="text-xs font-medium text-ink-3">{hint}</p>}
    </div>
  );
}

export function Notice({ children, tone = "amber" }: { children: React.ReactNode; tone?: "amber" | "brand" | "sky" }) {
  return (
    <div
      className={clsx(
        "rounded-2xl px-3.5 py-2.5 text-xs font-medium leading-relaxed",
        tone === "amber" && "bg-amber-50 text-amber-900",
        tone === "brand" && "bg-brand-soft text-brand-dark",
        tone === "sky" && "border border-sky-200 bg-sky-50 text-sky-900",
      )}
    >
      {children}
    </div>
  );
}
