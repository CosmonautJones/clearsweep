"use client";

import { useRef, useState } from "react";
import { Camera, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { uploadPhoto } from "@/lib/photos";
import { useAuth } from "@/components/providers/AuthProvider";
import { errMsg } from "@/lib/format";

/**
 * Tap to take/choose a photo → compressed client-side → uploaded to Supabase Storage.
 * Shows the current photo (if any) with a "retake" affordance.
 */
export function PhotoCapture({
  value,
  onUploaded,
  label = "Add photo",
  folder = "misc",
  className,
  disabled,
}: {
  value?: string | null;
  onUploaded: (url: string) => void | Promise<void>;
  label?: string;
  folder?: string;
  className?: string;
  disabled?: boolean;
}) {
  const { session } = useAuth();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !session) return;
    setBusy(true);
    setError(null);
    try {
      const url = await uploadPhoto(file, session.user.id, folder);
      await onUploaded(url);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={className}>
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => input.current?.click()}
        className={clsx(
          "relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-xl border-2 border-dashed transition",
          value ? "border-transparent" : "border-line bg-white hover:border-brand",
          (disabled || busy) && "opacity-70",
        )}
      >
        {value ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={value} alt={label} className="h-full w-full object-cover" />
            {!disabled && (
              <span className="absolute bottom-2 right-2 flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-1 text-xs font-semibold text-white">
                <RefreshCw className="h-3 w-3" /> Retake
              </span>
            )}
          </>
        ) : (
          <span className="flex flex-col items-center gap-1 text-ink-3">
            <Camera className="h-7 w-7" />
            <span className="text-sm font-semibold">{label}</span>
          </span>
        )}
        {busy && (
          <span className="absolute inset-0 flex items-center justify-center bg-white/70 text-sm font-semibold text-brand">
            Uploading…
          </span>
        )}
      </button>
      <input ref={input} type="file" accept="image/*" capture="environment" className="hidden" onChange={onPick} />
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
    </div>
  );
}
