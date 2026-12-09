"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, RefreshCw, RotateCcw } from "lucide-react";
import clsx from "clsx";
import { uploadPhoto } from "@/lib/photos";
import { useAuth } from "@/components/providers/AuthProvider";
import { errMsg } from "@/lib/format";
import { PhotoImg } from "@/components/ui/PhotoImg";

const MAX_RAW_BYTES = 20 * 1024 * 1024;

/**
 * Tap to take/choose a photo → compressed client-side → uploaded to Supabase Storage.
 * Keeps a local preview and preserves a failed File in memory so low-signal uploads can be retried
 * without retaking the photo.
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
  const [failedFile, setFailedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const sendFile = async (file: File) => {
    if (!session) {
      setError("Sign in again to upload photos.");
      return;
    }
    if (file.type && !file.type.startsWith("image/")) {
      setError("Choose a JPEG, PNG, or WebP photo.");
      return;
    }
    if (file.size > MAX_RAW_BYTES) {
      setError("That photo is over 20 MB. Choose a smaller image.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const url = await uploadPhoto(file, session.user.id, folder);
      await onUploaded(url);
      setFailedFile(null);
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        setPreviewUrl(null);
      }
    } catch (err) {
      setFailedFile(file);
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    const local = URL.createObjectURL(file);
    setPreviewUrl(local);
    await sendFile(file);
  };

  const shownUrl = value || previewUrl;

  return (
    <div className={className}>
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => input.current?.click()}
        className={clsx(
          "relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-xl border-2 border-dashed transition",
          shownUrl ? "border-transparent" : "border-line bg-card hover:border-brand",
          (disabled || busy) && "opacity-70",
        )}
      >
        {value ? (
          <>
            <PhotoImg src={value} alt={label} className="h-full w-full object-cover" />
            {!disabled && (
              <span className="absolute bottom-2 right-2 flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-1 text-xs font-semibold text-white">
                <RefreshCw className="h-3 w-3" /> Retake
              </span>
            )}
          </>
        ) : previewUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={previewUrl} alt={label} className="h-full w-full object-cover" />
        ) : (
          <span className="flex flex-col items-center gap-1 text-ink-3">
            <Camera className="h-7 w-7" />
            <span className="text-sm font-semibold">{label}</span>
          </span>
        )}
        {busy && (
          <span className="absolute inset-0 flex items-center justify-center bg-black/50 text-sm font-semibold text-white">
            Uploading…
          </span>
        )}
      </button>
      <input ref={input} type="file" accept="image/*" className="hidden" onChange={onPick} />
      {error && (
        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-danger">
          <span className="min-w-0">{error}</span>
          {failedFile && !busy && (
            <button
              type="button"
              onClick={() => sendFile(failedFile)}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-danger/40 px-2.5 py-1 font-semibold text-danger hover:bg-danger/10"
            >
              <RotateCcw className="h-3 w-3" /> Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
}
