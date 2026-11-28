"use client";

import { useState } from "react";
import clsx from "clsx";
import { forgetPhotoUrl, isStorageRef, usePhoto } from "@/lib/photos";

/**
 * <img> for a stored photo value. Private `sb://` refs are signed first (neutral skeleton meanwhile,
 * a small "Photo unavailable" note if that fails); `/demo/…` and older public links load directly.
 * `className` sizes all three states, so give it the box (`h-full w-full …`).
 */
export function PhotoImg({
  src,
  alt,
  className,
  loading,
  draggable,
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
  loading?: "lazy" | "eager";
  draggable?: boolean;
}) {
  // Bumped once when a signed link fails to load (expired or revoked) to ask for a fresh one.
  const [retry, setRetry] = useState<{ src: string; n: number; broken: boolean } | null>(null);
  const mine = retry && retry.src === src ? retry : null;
  const photo = usePhoto(src, mine?.n ?? 0);
  if (!src) return null;

  if (photo.status === "loading")
    return <span role="img" aria-label={`Loading ${alt || "photo"}`} className={clsx("block animate-pulse bg-surface-2", className)} />;

  if (photo.status !== "ready" || mine?.broken)
    return (
      <span
        role="img"
        aria-label={`${alt ? `${alt}: ` : ""}photo unavailable`}
        className={clsx("flex items-center justify-center bg-surface-2 p-1 text-center text-ink-3", className)}
      >
        <span className="text-[10px] font-semibold leading-tight">Photo unavailable</span>
      </span>
    );

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={photo.url}
      alt={alt}
      className={className}
      loading={loading}
      draggable={draggable}
      onError={() => {
        if (isStorageRef(src) && !mine) {
          forgetPhotoUrl(src);
          setRetry({ src, n: 1, broken: false });
        } else {
          setRetry({ src, n: mine?.n ?? 0, broken: true });
        }
      }}
    />
  );
}
