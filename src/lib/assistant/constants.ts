import { TIME_WINDOWS } from "@/lib/schedule";

/** 1.10.0: the assistant door's fixed choices, kept free of zod so the booking screen can use them cheaply. */
export const SERVICES = ["deep", "move_out", "maintenance"] as const;
export type AssistService = (typeof SERVICES)[number];
export const FLOORING = ["hardwood", "vinyl", "carpet", "tile", "stone"] as const;
export const CONDITIONS = ["light", "moderate", "heavy"] as const;
export const WINDOW_KEYS = TIME_WINDOWS.map((w) => w.key) as unknown as readonly [string, ...string[]];
