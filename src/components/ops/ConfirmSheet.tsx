"use client";

import { useEffect, useState } from "react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { opsErrorMessage } from "@/lib/ops";

/**
 * "Are you sure?" sheet for one server action. `run` resolves to the error (or null on success);
 * the sheet owns the busy state and shows the server's own message when it refuses.
 */
export function ConfirmSheet({
  open,
  onClose,
  title,
  children,
  confirmLabel,
  cancelLabel = "Not now",
  danger,
  run,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  run: () => Promise<unknown>;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const e = await run();
    setBusy(false);
    if (e) return setError(opsErrorMessage(e));
    onDone();
  };

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title={title}
      footer={
        <div className="flex gap-2">
          <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" disabled={busy} onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? "danger" : "primary"} size="lg" className="min-w-0 flex-1 px-4 leading-tight" loading={busy} onClick={confirm}>
            {confirmLabel}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-[15px] text-ink-2">
        {children}
        <ErrorNote>{error}</ErrorNote>
      </div>
    </Sheet>
  );
}

/** One consequence line inside a confirm sheet. */
export function Consequence({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2.5">
      <span aria-hidden className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-ink-3" />
      <span>{children}</span>
    </li>
  );
}
