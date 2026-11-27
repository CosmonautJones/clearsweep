import type { RoomType } from "@/lib/types";

/** Quick-add chips → room type (drives the checkpoint checklist server-side). */
export const QUICK_ROOMS: { name: string; type: RoomType }[] = [
  { name: "Kitchen", type: "kitchen" },
  { name: "Bathroom", type: "bathroom" },
  { name: "Bedroom", type: "bedroom" },
  { name: "Living Room", type: "living" },
  { name: "Dining Room", type: "other" },
  { name: "Office", type: "other" },
  { name: "Laundry", type: "other" },
  { name: "Hallway", type: "other" },
  { name: "Garage", type: "other" },
];

/**
 * Base checkpoint list per room type (mirrors SQL room_checkpoints; deep / move-out add
 * baseboards etc. server-side). Customers can add one optional guided detail shot per checkpoint.
 */
export const ROOM_CHECKPOINTS: Record<RoomType, string[]> = {
  kitchen: ["Counters & backsplash", "Stovetop & range hood", "Sink & faucet", "Appliance exteriors", "Floor"],
  bathroom: ["Toilet", "Tub / shower & glass", "Sink, vanity & mirror", "Floor"],
  bedroom: ["Dust surfaces", "Bed made / linens", "Floor & under bed"],
  living: ["Dust surfaces", "Upholstery vacuumed", "Floor"],
  other: ["Surfaces", "Floor"],
};

export const ROOM_TYPE_LABEL: Record<RoomType, string> = {
  kitchen: "Kitchen",
  bathroom: "Bathroom",
  bedroom: "Bedroom",
  living: "Living",
  other: "Other",
};

/** Guess a room type from a free-typed name. */
export function guessRoomType(name: string): RoomType {
  const n = name.toLowerCase();
  if (/kitchen/.test(n)) return "kitchen";
  if (/bath|powder|restroom|wc/.test(n)) return "bathroom";
  if (/bed|nursery|guest/.test(n)) return "bedroom";
  if (/living|family|den|lounge/.test(n)) return "living";
  return "other";
}

/** "Bedroom" → "Bedroom 2" (lowest free number) when the name is already used. */
export function uniqueRoomName(base: string, existing: string[]): string {
  const taken = new Set(existing.map((n) => n.trim().toLowerCase()));
  const clean = base.trim();
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n++) {
    const candidate = `${clean} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
