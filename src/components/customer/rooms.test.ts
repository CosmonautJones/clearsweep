import { describe, expect, it } from "vitest";
import { starterRooms } from "./rooms";

describe("starterRooms", () => {
  it("builds kitchen, living room, then each bedroom and bathroom", () => {
    expect(starterRooms(2, 1).map((r) => r.name)).toEqual(["Kitchen", "Living Room", "Bedroom 1", "Bedroom 2", "Bathroom"]);
  });
  it("counts a half bath as a bathroom", () => {
    const rooms = starterRooms(1, 1.5);
    expect(rooms.filter((r) => r.type === "bathroom").map((r) => r.name)).toEqual(["Bathroom 1", "Bathroom 2"]);
    expect(rooms.find((r) => r.type === "bedroom")?.name).toBe("Bedroom");
  });
  it("handles a studio and stays within the room limit", () => {
    expect(starterRooms(0, 1).map((r) => r.type)).toEqual(["kitchen", "living", "bathroom"]);
    expect(starterRooms(10, 10, 20)).toHaveLength(20);
    expect(starterRooms(Number.NaN, -2).map((r) => r.name)).toEqual(["Kitchen", "Living Room"]);
  });
});
