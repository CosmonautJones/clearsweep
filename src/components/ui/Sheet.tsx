"use client";

import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import clsx from "clsx";

/**
 * Bottom sheet. `modal={false}` keeps it out of the browser's top layer: needed around Stripe, whose
 * 3-D Secure challenge is added to <body> and would sit unreachable underneath a modal dialog.
 */
export function Sheet({ open, onClose, title, children, footer, tall, modal = true }: {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  tall?: boolean;
  modal?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    if (modal) dialog.showModal();
    else dialog.show();
    return () => dialog.close();
  }, [open, modal]);
  // A non-modal dialog doesn't make the page behind it inert, so do that by hand: everything on <body>
  // except this sheet and Stripe's own frames (its 3-D Secure challenge is added to <body> later and
  // must stay usable; anything added after this runs is left alone).
  useEffect(() => {
    const dialog = ref.current;
    if (!open || modal || !dialog) return;
    const held = [...document.body.children].filter(
      (el) =>
        el !== dialog &&
        !el.contains(dialog) &&
        !["IFRAME", "SCRIPT", "STYLE", "LINK"].includes(el.tagName) &&
        !el.querySelector("iframe") &&
        !el.hasAttribute("inert"),
    );
    for (const el of held) el.setAttribute("inert", "");
    return () => {
      for (const el of held) el.removeAttribute("inert");
    };
  }, [open, modal]);
  // A non-modal dialog gets no `cancel` event from Escape.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open || modal) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, modal]);

  if (!open) return null;
  const sheet = (
    <dialog
      ref={ref}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : "Details"}
      aria-modal={modal ? undefined : true}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      className={clsx(
        "cs-sheet fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden p-0 text-ink backdrop:bg-black/40",
        modal ? "bg-transparent" : "z-[1000] bg-black/40",
      )}
    >
      <div className={clsx(
        "absolute inset-x-0 bottom-0 mx-auto flex w-full max-w-md flex-col rounded-t-3xl bg-white shadow-2xl animate-slide-up",
        tall ? "h-[90dvh]" : "max-h-[90dvh]",
      )}>
        <div aria-hidden className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full bg-line" />
        <div className="flex items-center justify-between gap-2 px-5 pb-2 pt-3">
          <div id={titleId} className="text-lg font-bold">{title}</div>
          <button type="button" onClick={onClose} className="grid h-11 w-11 shrink-0 place-items-center rounded-full hover:bg-surface-2" aria-label="Close">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className={clsx("min-h-0 flex-1 overflow-y-auto overscroll-contain px-5", footer ? "pb-4" : "pb-[max(16px,env(safe-area-inset-bottom))]")}>{children}</div>
        {footer && <div className="border-t border-line px-5 py-3 pb-[max(12px,env(safe-area-inset-bottom))]">{footer}</div>}
      </div>
    </dialog>
  );
  // Outside every stacking context (a sheet opened from the sticky header would otherwise sit under the bottom nav).
  return modal ? sheet : createPortal(sheet, document.body);
}
