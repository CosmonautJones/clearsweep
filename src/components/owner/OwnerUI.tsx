"use client";

import Link from "next/link";
import clsx from "clsx";
import { STATUS_LABEL } from "@/lib/format";
import type { JobStatus } from "@/lib/types";

/** Big-number KPI tile (DoorDash dashboard style). */
export function KpiTile({
  label,
  value,
  sub,
  icon: Icon,
  tone = "plain",
  className,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  icon?: React.ComponentType<{ className?: string }>;
  tone?: "plain" | "brand" | "dark";
  className?: string;
}) {
  return (
    <div
      className={clsx(
        "rounded-2xl p-3.5 shadow-card",
        tone === "brand" && "bg-brand text-white",
        tone === "dark" && "bg-hero text-white",
        tone === "plain" && "border border-line/60 bg-card",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <p className={clsx("text-[11px] font-bold uppercase tracking-wider", tone === "plain" ? "text-ink-3" : "text-white/80")}>
          {label}
        </p>
        {Icon && <Icon className={clsx("h-4 w-4 shrink-0", tone === "plain" ? "text-brand" : "text-white/80")} />}
      </div>
      <p className="mt-1 text-2xl font-black tabular-nums tracking-tight">{value}</p>
      {sub && <p className={clsx("mt-0.5 text-xs", tone === "plain" ? "text-ink-3" : "text-white/80")}>{sub}</p>}
    </div>
  );
}

export const STATUS_ORDER: JobStatus[] = [
  "open",
  "accepted",
  "in_progress",
  "scope_adjustment_pending",
  "touch_up",
  "pending_review",
  "completed",
  "cancelled",
];

// Fill colors for the stacked status bar (non-brand, readable on white). Brand is used for "in progress".
const BAR: Record<JobStatus, string> = {
  open: "bg-amber-400",
  accepted: "bg-sky-500",
  in_progress: "bg-brand",
  scope_adjustment_pending: "bg-orange-500",
  touch_up: "bg-orange-300",
  pending_review: "bg-violet-500",
  completed: "bg-emerald-500",
  cancelled: "bg-zinc-300",
};

/** Stacked horizontal bar + legend of job counts by status. */
export function StatusStack({ counts }: { counts: Partial<Record<JobStatus, number>> }) {
  const items = STATUS_ORDER.map((s) => ({ s, n: counts[s] ?? 0 })).filter((x) => x.n > 0);
  const total = items.reduce((a, b) => a + b.n, 0);
  if (!total) return <p className="text-sm text-ink-3">No jobs yet.</p>;
  return (
    <div>
      <div className="flex h-4 w-full gap-0.5 overflow-hidden rounded-full bg-surface-2" role="img" aria-label="Jobs by status">
        {items.map(({ s, n }) => (
          <div key={s} className={clsx("h-full first:rounded-l-full last:rounded-r-full", BAR[s])} style={{ width: `${(n / total) * 100}%` }} title={`${STATUS_LABEL[s]}: ${n}`} />
        ))}
      </div>
      <ul className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5">
        {items.map(({ s, n }) => (
          <li key={s}>
            <Link
              href={`/owner/jobs?status=${s}`}
              className="flex items-center gap-2 rounded-lg px-1.5 py-1 text-sm transition hover:bg-surface-2"
            >
              <span className={clsx("h-2.5 w-2.5 shrink-0 rounded-full", BAR[s])} />
              <span className="min-w-0 flex-1 truncate text-ink-2">{STATUS_LABEL[s]}</span>
              <span className="font-bold tabular-nums">{n}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Labelled numeric input with optional $ prefix / unit suffix. Value is a string so partial edits are allowed. */
export function NumField({
  label,
  value,
  onChange,
  prefix,
  suffix,
  hint,
  step = "any",
  invalid,
  className,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  prefix?: string;
  suffix?: string;
  hint?: string;
  step?: number | "any";
  invalid?: boolean;
  className?: string;
}) {
  return (
    <label className={clsx("block", className)}>
      <span className="text-xs font-semibold text-ink-2">{label}</span>
      <div
        className={clsx(
          "mt-1 flex h-11 items-center rounded-xl border bg-card px-3 focus-within:border-brand",
          invalid ? "border-danger" : "border-line",
        )}
      >
        {prefix && <span className="shrink-0 pr-1 text-ink-3">{prefix}</span>}
        <input
          type="number"
          inputMode="decimal"
          step={step}
          min={0}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || undefined}
          className="w-full min-w-0 bg-transparent text-[15px] font-bold tabular-nums outline-none"
        />
        {suffix && <span className="shrink-0 whitespace-nowrap pl-1 text-sm text-ink-3">{suffix}</span>}
      </div>
      {hint && <span className="mt-0.5 block text-[11px] text-ink-3">{hint}</span>}
    </label>
  );
}

export function TextField({
  label,
  value,
  onChange,
  placeholder,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  hint?: string;
}) {
  return (
    <label className="block">
      <span className="text-xs font-semibold text-ink-2">{label}</span>
      <input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 h-11 w-full rounded-xl border border-line bg-card px-3 text-[15px] outline-none focus:border-brand"
      />
      {hint && <span className="mt-0.5 block text-[11px] text-ink-3">{hint}</span>}
    </label>
  );
}

/** iOS-style switch. */
export function Toggle({
  on,
  onChange,
  disabled,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={clsx(
        "relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition disabled:opacity-50",
        on ? "bg-brand" : "bg-line",
      )}
    >
      <span className={clsx("inline-block h-5 w-5 rounded-full bg-white shadow transition", on ? "translate-x-6" : "translate-x-1")} />
    </button>
  );
}

/** Segmented chip picker. */
export function Chips<T extends string>({
  options,
  value,
  onChange,
  multi,
}: {
  options: { id: T; label: string }[];
  value: T | T[];
  onChange: (v: T) => void;
  multi?: boolean;
}) {
  const sel = (id: T) => (multi ? (value as T[]).includes(id) : value === id);
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          onClick={() => onChange(o.id)}
          aria-pressed={sel(o.id)}
          className={clsx(
            "rounded-full border px-3 py-1.5 text-xs font-bold transition",
            sel(o.id) ? "border-ink bg-ink text-on-ink" : "border-line bg-card text-ink-2 hover:bg-surface-2",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Panel({ title, action, children, className }: { title?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={clsx("rounded-2xl border border-line/60 bg-card p-4 shadow-card", className)}>
      {(title || action) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="text-[15px] font-extrabold">{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}
