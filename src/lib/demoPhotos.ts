import type { RoomType } from "./types";

const DEMO_TYPE: Record<RoomType, string> = {
  kitchen: "kitchen",
  bathroom: "bathroom",
  bedroom: "bedroom",
  living: "living",
  other: "living",
};
export const demoRoomImage = (type: RoomType | null | undefined, stage: "dirty" | "clean") =>
  `/demo/rooms/${DEMO_TYPE[type ?? "other"] ?? "living"}-${stage}.svg`;
