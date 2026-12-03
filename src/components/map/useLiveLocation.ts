"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface LivePosition {
  lat: number;
  lng: number;
  /** Radius of the 68% confidence circle, in meters. */
  accuracy: number;
  /** Degrees clockwise from north while moving; null when standing still or unknown. */
  heading: number | null;
}

export type LiveStatus = "idle" | "locating" | "on" | "denied" | "unavailable";

/**
 * The device's own position (the blue "you are here" dot).
 *
 * Nothing asks for permission on page load: `start()` is only called from the locate button. If the
 * browser already has permission (the user said yes on an earlier visit) the dot comes back on its own.
 */
export function useLiveLocation() {
  const [status, setStatus] = useState<LiveStatus>("idle");
  const [pos, setPos] = useState<LivePosition | null>(null);
  const watchId = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (watchId.current != null && typeof navigator !== "undefined") navigator.geolocation?.clearWatch(watchId.current);
    watchId.current = null;
  }, []);

  const start = useCallback(() => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setStatus("unavailable");
      return;
    }
    if (watchId.current != null) return;
    setStatus((s) => (s === "on" ? s : "locating"));
    watchId.current = navigator.geolocation.watchPosition(
      (p) => {
        const { latitude, longitude, accuracy, heading, speed } = p.coords;
        setPos({
          lat: latitude,
          lng: longitude,
          accuracy: Number.isFinite(accuracy) ? accuracy : 0,
          heading: heading != null && Number.isFinite(heading) && (speed ?? 0) > 0.5 ? heading : null,
        });
        setStatus("on");
      },
      (err) => {
        stop();
        // Keep a last good fix on a transient timeout; a refusal clears it.
        if (err.code === err.PERMISSION_DENIED) {
          setPos(null);
          setStatus("denied");
        } else {
          setStatus((s) => (s === "on" ? s : "unavailable"));
        }
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 },
    );
  }, [stop]);

  // Already allowed on an earlier visit: show the dot without a tap. Never prompts.
  useEffect(() => {
    let alive = true;
    navigator.permissions
      ?.query({ name: "geolocation" as PermissionName })
      .then((p) => {
        if (alive && p.state === "granted") start();
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [start]);

  useEffect(() => stop, [stop]);

  return { status, pos, start };
}
