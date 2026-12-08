"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import clsx from "clsx";

/** How long the sheet takes to slide away; matches --animate-slide-down. */
const CLOSE_MS = 200;

/**
 * Bottom sheet. `modal={false}` keeps it out of the browser's top layer: needed around Stripe, whose
 * 3-D Secure challenge is added to <body> and would sit unreachable underneath a modal dialog.
 */
export function Sheet({ open, onClose, title, children, footer, tall, wide, disableClose, modal = true }: {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  tall?: boolean;
  wide?: boolean;
  disableClose?: boolean;
  modal?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // The sheet stays mounted for a moment after `open` turns false so it can slide back down.
  const [shown, setShown] = useState(open);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (open) {
      setShown(true);
      setClosing(false);
      return;
    }
    if (!shown) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setShown(false);
      return;
    }
    setClosing(true);
    const t = window.setTimeout(() => {
      setShown(false);
      setClosing(false);
    }, CLOSE_MS);
    return () => window.clearTimeout(t);
  }, [open, shown]);
  // What to draw while sliding away: callers usually clear their content the moment they close.
  const last = useRef({ title, children, footer });
  if (open) last.current = { title, children, footer };
  const view = open ? { title, children, footer } : last.current;

  useEffect(() => {
    const dialog = ref.current;
    if (!shown || !dialog) return;
    // Focus the dialog itself, not the first button inside the panel: the panel starts below the
    // screen, and a browser that scrolls the focused button into view makes the sheet jump (iOS).
    dialog.setAttribute("autofocus", "");
    if (modal) dialog.showModal();
    else dialog.show();
    dialog.scrollTop = 0;
    return () => dialog.close();
  }, [shown, modal]);
  // A non-modal dialog doesn't make the page behind it inert, so do that by hand: everything on <body>
  // except this sheet and Stripe's own frames (its 3-D Secure challenge is added to <body> later and
  // must stay usable; anything added after this runs is left alone).
  useEffect(() => {
    const dialog = ref.current;
    if (!shown || modal || !dialog) return;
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
  }, [shown, modal]);
  // A non-modal dialog gets no `cancel` event from Escape.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open || modal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !disableClose) close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, modal, disableClose]);

  if (!shown) return null;
  title = view.title;
  children = view.children;
  footer = view.footer;
  const sheet = (
    <dialog
      ref={ref}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : "Details"}
      aria-modal={modal ? undefined : true}
      onCancel={(event) => { event.preventDefault(); if (!disableClose) onClose(); }}
      onClick={event => { if (event.target === event.currentTarget && !disableClose) onClose(); }}
      onScroll={(event) => { event.currentTarget.scrollTop = 0; }}
      tabIndex={-1}
      className={clsx(
        "cs-sheet fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-clip p-0 text-ink outline-none backdrop:bg-black/40",
        modal ? "bg-transparent" : "z-[1000] bg-black/40",
        !modal && (closing ? "animate-fade-out" : "animate-fade-in"),
        closing && "cs-sheet-closing pointer-events-none",
      )}
    >
      <div className={clsx(
        "absolute inset-x-0 bottom-0 mx-auto flex w-full flex-col rounded-t-3xl bg-card shadow-2xl will-change-transform",
        wide ? "max-w-md md:max-w-2xl" : "max-w-md",
        closing ? "animate-slide-down" : "animate-slide-up",
        tall ? "h-[90dvh]" : "max-h-[90dvh]",
      )}>
        <div aria-hidden className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full bg-line" />
        <div className="flex items-center justify-between gap-2 px-5 pb-2 pt-3">
          <div id={titleId} className="text-lg font-bold">{title}</div>
          <button
            type="button"
            disabled={disableClose}
            onClick={() => { if (!disableClose) onClose(); }}
            className={clsx("grid h-11 w-11 shrink-0 place-items-center rounded-full hover:bg-surface-2", disableClose && "cursor-not-allowed opacity-40")}
            aria-label="Close"
          >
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
