"use client";

import { useSyncExternalStore } from "react";

/**
 * Whether this database has the notifications schema. The public demo ships this code before the
 * migration lands, so everything notification-related stays hidden until one read has succeeded,
 * and is switched off for good (no more requests) once the table is reported missing.
 */
export type Availability = "unknown" | "yes" | "no";

let availability: Availability = "unknown";
const listeners = new Set<() => void>();

export function getAvailability(): Availability {
  return availability;
}
export function setAvailability(next: Availability) {
  if (availability === next || availability === "no") return;
  availability = next;
  listeners.forEach((l) => l());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useNotificationsAvailability(): Availability {
  return useSyncExternalStore(subscribe, getAvailability, () => "unknown" as Availability);
}
