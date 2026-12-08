"use client";

import { useEffect } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { PhotoImg } from "./PhotoImg";
import { StageBadge, type PhotoStage } from "./Stage";

export interface LightboxItem {
  src: string;
  alt: string;
  stage?: PhotoStage;
  caption?: string;
}

/**
 * Full-screen accessible photo lightbox. Supports Escape to close and Left/Right arrow keys when
 * viewing a gallery of photos.
 */
export function PhotoLightbox({
  items,
  index,
  onClose,
  onChange,
}: {
  items: LightboxItem[];
  index: number | null;
  onClose: () => void;
  onChange?: (next: number) => void;
}) {
  const open = index !== null && index >= 0 && index < items.length;
  const current = open ? items[index] : null;

  useEffect(() => {
    if (!open || index === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && onChange && items.length > 1) {
        e.preventDefault();
        onChange((index - 1 + items.length) % items.length);
      } else if (e.key === "ArrowRight" && onChange && items.length > 1) {
        e.preventDefault();
        onChange((index + 1) % items.length);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, index, items.length, onClose, onChange]);

  if (!open || !current || index === null || typeof document === "undefined") return null;

  const multi = items.length > 1 && !!onChange;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={current.alt || "Photo preview"}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[1200] flex flex-col bg-black/92 text-white backdrop-blur-xs"
    >
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          {current.stage && <StageBadge stage={current.stage} />}
          <span className="truncate text-sm font-semibold">{current.caption ?? current.alt}</span>
          {multi && (
            <span className="shrink-0 text-xs text-white/70">
              {index + 1} / {items.length}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close photo preview"
          className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-6">
        {multi && (
          <button
            type="button"
            onClick={() => onChange!((index - 1 + items.length) % items.length)}
            aria-label="Previous photo"
            className="absolute left-3 z-10 grid h-11 w-11 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>
        )}
        <PhotoImg
          src={current.src}
          alt={current.alt}
          className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
        />
        {multi && (
          <button
            type="button"
            onClick={() => onChange!((index + 1) % items.length)}
            aria-label="Next photo"
            className="absolute right-3 z-10 grid h-11 w-11 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <ChevronRight className="h-6 w-6" />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
