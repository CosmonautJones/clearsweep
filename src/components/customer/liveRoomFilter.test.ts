import { describe, expect, it } from "vitest";
import { liveRoomFilter } from "./liveRoomFilter";

describe("liveRoomFilter", () => {
  it("listens to the rooms of cleans still under way only, in a stable order", () => {
    expect(
      liveRoomFilter([
        { id: "b", status: "accepted" },
        { id: "a", status: "in_progress" },
        { id: "c", status: "completed" },
        { id: "d", status: "cancelled" },
        { id: "a", status: "in_progress" },
      ]),
    ).toBe("job_id=in.(a,b)");
  });

  it("listens to no rooms when nothing is under way, and caps the list at 100", () => {
    expect(liveRoomFilter([{ id: "c", status: "completed" }])).toBeNull();
    expect(liveRoomFilter(null)).toBeNull();
    const many = Array.from({ length: 150 }, (_, i) => ({ id: String(i).padStart(3, "0"), status: "open" }));
    expect(liveRoomFilter(many)?.split(",").length).toBe(100);
  });
});
