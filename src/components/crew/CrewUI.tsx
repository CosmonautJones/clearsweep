"use client";

import { useEffect } from "react";
import clsx from "clsx";
import { CheckCircle2, AlertCircle } from "lucide-react";

/** Transient toast that floats above the bottom nav. */
export function Toast({
  message,
  tone = "info",
  onDone,
  ms = 3200,
}: {
  message: string | null;
  tone?: "info" | "error" | "success";
  onDone: () => void;
  ms?: number;
}) {
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(onDone, ms);
    return () => clearTimeout(t);
  }, [message, ms, onDone]);
  if (!message) return null;
  const Icon = tone === "error" ? AlertCircle : CheckCircle2;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-[900] flex justify-center px-4">
      <div
        role="status"
        className={clsx(
          "pointer-events-auto flex max-w-md items-center gap-2 rounded-2xl px-4 py-3 text-sm font-semibold shadow-2xl animate-slide-up",
          tone === "error" ? "bg-danger text-white" : tone === "success" ? "bg-brand text-white" : "bg-ink text-on-ink",
        )}
      >
        <Icon className="h-4 w-4 shrink-0" />
        {message}
      </div>
    </div>
  );
}

/** Sticky action bar pinned just above the bottom nav (thumb zone). Pair with <BottomBarSpacer/>. */
export function BottomBar({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-[450] flex justify-center">
      <div className={clsx("pointer-events-auto w-full max-w-md border-t border-line bg-card/95 px-4 py-3 backdrop-blur", className)}>
        {children}
      </div>
    </div>
  );
}

export function BottomBarSpacer() {
  return <div aria-hidden className="h-24" />;
}

/** Small labelled stat used in job headers and summaries. */
export function Stat({ label, value, className }: { label: string; value: React.ReactNode; className?: string }) {
  return (
    <div className={clsx("rounded-xl bg-surface px-3 py-2", className)}>
      <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">{label}</div>
      <div className="mt-0.5 text-[15px] font-bold text-ink">{value}</div>
    </div>
  );
}
