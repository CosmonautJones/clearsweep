"use client";

import clsx from "clsx";
import { Loader2 } from "lucide-react";
import type { JobStatus } from "@/lib/types";
import { STATUS_LABEL } from "@/lib/format";
import { PhotoImg } from "./PhotoImg";

// ---------- Button ----------
type BtnVariant = "primary" | "secondary" | "ghost" | "danger" | "dark";
export function Button({
  variant = "primary",
  size = "md",
  loading,
  full,
  className,
  children,
  disabled,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant;
  size?: "sm" | "md" | "lg";
  loading?: boolean;
  full?: boolean;
}) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={clsx(
        "inline-flex items-center justify-center gap-2 rounded-full font-semibold transition active:scale-[0.98] disabled:opacity-50 disabled:active:scale-100",
        {
          primary: "bg-brand text-white hover:bg-brand-dark",
          secondary: "bg-surface-2 text-ink hover:bg-line",
          ghost: "bg-transparent text-ink hover:bg-surface-2",
          danger: "bg-danger text-white hover:opacity-90",
          dark: "bg-ink text-on-ink hover:opacity-90",
        }[variant],
        { sm: "h-9 px-4 text-sm", md: "h-11 px-5 text-[15px]", lg: "h-14 px-6 text-base" }[size],
        full && "w-full",
        className,
      )}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" />}
      {children}
    </button>
  );
}

// ---------- Card ----------
export function Card({ className, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return <div {...rest} className={clsx("rounded-2xl bg-card shadow-card border border-line/60", className)} />;
}

// ---------- Status badge ----------
const STATUS_STYLE: Record<JobStatus, string> = {
  open: "bg-amber-100 text-amber-800",
  accepted: "bg-sky-100 text-sky-800",
  in_progress: "bg-brand-soft text-brand-dark",
  scope_adjustment_pending: "bg-orange-100 text-orange-800",
  pending_review: "bg-violet-100 text-violet-800",
  touch_up: "bg-orange-100 text-orange-800",
  completed: "bg-surface-2 text-ink-2",
  cancelled: "bg-surface-2 text-ink-3 line-through",
};
export function StatusBadge({ status, label, className }: { status: JobStatus; label?: string; className?: string }) {
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold",
        STATUS_STYLE[status],
        className,
      )}
    >
      {status === "in_progress" && <span className="h-1.5 w-1.5 rounded-full bg-brand animate-pulse" />}
      {label ?? STATUS_LABEL[status]}
    </span>
  );
}

// ---------- Pill / chip ----------
export function Pill({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span className={clsx("inline-flex items-center gap-1 rounded-full bg-surface-2 px-2.5 py-1 text-xs font-medium text-ink-2", className)}>
      {children}
    </span>
  );
}

// ---------- Spinner / empty / error ----------
export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={clsx("h-6 w-6 animate-spin text-brand", className)} />;
}

/**
 * 1.9.0: a page-shaped placeholder instead of a lone spinner. The page's outline (title, a row of
 * tiles, a few cards) shows at once, so the first second reads as "arriving", not "stuck". It fades
 * in after a beat so a quick load never flashes it, and only pulses when the device allows motion.
 */
export function PageLoader() {
  return (
    <div role="status" aria-live="polite" className="space-y-4 pt-1 animate-[fade-in_200ms_ease-out_150ms_both]">
      <span className="sr-only">Loading ScrubSite</span>
      <div aria-hidden="true" className="space-y-4 motion-safe:animate-pulse">
        <div className="space-y-2">
          <div className="h-3 w-24 rounded-full bg-surface-2" />
          <div className="h-7 w-48 rounded-lg bg-surface-2" />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="h-20 rounded-2xl bg-surface-2" />
          <div className="h-20 rounded-2xl bg-surface-2" />
        </div>
        <div className="h-28 rounded-2xl bg-surface-2" />
        <div className="h-28 rounded-2xl bg-surface-2" />
      </div>
    </div>
  );
}

export function EmptyState({ icon, title, body, action }: { icon?: React.ReactNode; title: string; body?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      {icon && <div className="mb-1 text-ink-3">{icon}</div>}
      <p className="font-semibold text-ink">{title}</p>
      {body && <p className="text-sm text-ink-3">{body}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function ErrorNote({ children }: { children: React.ReactNode }) {
  if (!children) return null;
  return <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-danger">{children}</p>;
}

// ---------- Photo ----------
export function Photo({
  src,
  alt,
  label,
  className,
  onClick,
}: {
  src: string | null | undefined;
  alt: string;
  label?: string;
  className?: string;
  onClick?: () => void;
}) {
  return (
    <div
      onClick={onClick}
      className={clsx(
        "relative overflow-hidden rounded-xl bg-surface-2 aspect-[4/3]",
        onClick && "cursor-pointer",
        className,
      )}
    >
      {src ? (
        <PhotoImg src={src} alt={alt} className="h-full w-full object-cover" loading="lazy" />
      ) : (
        <div className="flex h-full w-full items-center justify-center pt-5 text-xs text-ink-3">No photo yet</div>
      )}
      {label && (
        <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-white">
          {label}
        </span>
      )}
    </div>
  );
}

// ---------- Section header ----------
export function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-2 mt-6 flex items-center justify-between px-1">
      <h2 className="text-[13px] font-bold uppercase tracking-wider text-ink-3">{children}</h2>
      {action}
    </div>
  );
}
