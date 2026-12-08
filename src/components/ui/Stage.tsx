"use client";

import { useRef, useState } from "react";
import clsx from "clsx";
import { MoveHorizontal } from "lucide-react";
import { PhotoImg } from "./PhotoImg";

/** Photo-stage color badges (Gemini mockup style): who took it and when. */
export type PhotoStage = "customer" | "before" | "after" | "baseline";
const STAGE: Record<PhotoStage, { label: string; cls: string }> = {
  customer: { label: "Customer", cls: "bg-sky-600" },
  before: { label: "Before", cls: "bg-amber-500" },
  after: { label: "After", cls: "bg-emerald-600" },
  baseline: { label: "Baseline", cls: "bg-violet-600" },
};

export function StageBadge({ stage, className, children }: { stage: PhotoStage; className?: string; children?: React.ReactNode }) {
  const s = STAGE[stage];
  return (
    <span className={clsx("inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white shadow", s.cls, className)}>
      {children ?? s.label}
    </span>
  );
}

/** A photo with a stage badge pinned top-left. */
export function StagedPhoto({ src, stage, alt, className, onClick }: { src: string | null | undefined; stage: PhotoStage; alt: string; className?: string; onClick?: () => void }) {
  return (
    <div
      onClick={onClick}
      {...(onClick
        ? {
            role: "button",
            tabIndex: 0,
            "aria-label": `View ${alt}`,
            onKeyDown: (e: React.KeyboardEvent) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            },
          }
        : {})}
      className={clsx("relative aspect-[4/3] overflow-hidden rounded-xl bg-surface-2", onClick && "cursor-pointer", className)}
    >
      {src ? (
        <PhotoImg src={src} alt={alt} className="h-full w-full object-cover" loading="lazy" />
      ) : (
        // pt-6 keeps the placeholder clear of the stage badge pinned top-left, even on small 3-up tiles.
        <div className="flex h-full items-center justify-center px-1 pt-6 text-[11px] leading-tight text-ink-3">Waiting…</div>
      )}
      <StageBadge stage={stage} className="absolute left-2 top-2" />
    </div>
  );
}

/**
 * Drag-to-wipe comparison (e.g. Baseline vs today's After). Works with mouse and touch.
 * Left image shows on the left of the handle, right image on the right.
 */
export function CompareSlider({
  left,
  right,
  leftStage = "baseline",
  rightStage = "after",
  className,
}: {
  left: string;
  right: string;
  leftStage?: PhotoStage;
  rightStage?: PhotoStage;
  className?: string;
}) {
  const [pos, setPos] = useState(50);
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; active: boolean } | null>(null);
  const move = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    setPos(Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100)));
  };
  return (
    <div
      ref={box}
      role="slider"
      tabIndex={0}
      aria-label={`Compare ${STAGE[leftStage].label} and ${STAGE[rightStage].label} photos`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pos)}
      aria-valuetext={`${Math.round(pos)}% ${STAGE[leftStage].label}, ${100 - Math.round(pos)}% ${STAGE[rightStage].label}`}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setPos((p) => Math.max(0, p - 10));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          setPos((p) => Math.min(100, p + 10));
        } else if (e.key === "Home") {
          e.preventDefault();
          setPos(0);
        } else if (e.key === "End") {
          e.preventDefault();
          setPos(100);
        }
      }}
      // touch-pan-y: vertical swipes still scroll the page; horizontal drags move the wipe.
      className={clsx("relative aspect-[4/3] touch-pan-y select-none overflow-hidden rounded-xl bg-surface-2 focus-visible:outline-2 focus-visible:outline-brand", className)}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        drag.current = { x: e.clientX, active: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        if (!d.active && Math.abs(e.clientX - d.x) > 6) {
          d.active = true;
          (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        }
        if (d.active) move(e.clientX);
      }}
      onPointerUp={(e) => {
        // A tap (no drag) jumps the wipe to that spot.
        if (drag.current && !drag.current.active) move(e.clientX);
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
    >
      <PhotoImg src={right} alt={`${STAGE[rightStage].label} photo`} className="absolute inset-0 h-full w-full object-cover" draggable={false} />
      <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}>
        <PhotoImg src={left} alt={`${STAGE[leftStage].label} photo`} className="h-full w-full object-cover" draggable={false} />
      </div>
      <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.15)]" style={{ left: `${pos}%` }}>
        <span className="absolute top-1/2 left-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white text-zinc-900 shadow-lg">
          <MoveHorizontal className="h-4 w-4" />
        </span>
      </div>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setPos(100); }}
        aria-label={`Show full ${STAGE[leftStage].label} photo`}
        className="absolute left-2 top-2"
      >
        <StageBadge stage={leftStage} />
      </button>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setPos(0); }}
        aria-label={`Show full ${STAGE[rightStage].label} photo`}
        className="absolute right-2 top-2"
      >
        <StageBadge stage={rightStage} />
      </button>
    </div>
  );
}
