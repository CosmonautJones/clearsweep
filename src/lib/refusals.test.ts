import { describe, expect, it } from "vitest";
import { missingPhotos, noShowTooEarly, photoHint, refusalOf, windowStartLabel } from "./refusals";

const OTHER = "aaaaaaaa-0000-4000-8000-000000000003";

describe("refusalOf", () => {
  it("CS012 carries the clashing clean", () => {
    const message = "You already have a clean in this arrival window. Hand that one back first, or pick a different clean.";
    expect(refusalOf({ code: "CS012", message, details: OTHER })).toEqual({ kind: "overlap", message, otherJobId: OTHER });
  });

  it("CS012 without a usable id still explains itself (a customer is not told whose clean it is)", () => {
    expect(refusalOf({ code: "CS012", message: "Your cleaner isn't free in that arrival window.", details: null })).toMatchObject({ kind: "overlap", otherJobId: null });
    expect(refusalOf({ code: "CS012", message: "", details: "not-an-id" })).toEqual({
      kind: "overlap",
      message: "This cleaner already has a clean in this arrival window.",
      otherJobId: null,
    });
  });

  it("CS013 is the too-early no-show", () => {
    expect(refusalOf({ code: "CS013", message: "A customer no-show can only be recorded once the arrival window has started. To call this clean off before then, cancel it instead." })).toMatchObject({ kind: "too_early" });
  });

  it("CS014 lists the rooms from the JSON details", () => {
    const r = refusalOf({ code: "CS014", message: "Add a Before photo for Kitchen before you submit.", details: '{"before":["r1","r2"],"after":["r1"]}' });
    expect(r).toEqual({ kind: "photos", message: "Add a Before photo for Kitchen before you submit.", before: ["r1", "r2"], after: ["r1"] });
  });

  it("CS014 with unreadable details keeps the sentence", () => {
    expect(refusalOf({ code: "CS014", message: "Add photos.", details: "{oops" })).toEqual({ kind: "photos", message: "Add photos.", before: [], after: [] });
    expect(refusalOf({ code: "CS014", message: "Add photos.", details: { before: ["r1", 7] } })).toMatchObject({ before: ["r1"], after: [] });
  });

  it("anything else is not one of these", () => {
    expect(refusalOf({ code: "P0001", message: "This job was already taken" })).toBeNull();
    expect(refusalOf({ code: "PGRST202", message: "Could not find the function" })).toBeNull();
    expect(refusalOf(new Error("offline"))).toBeNull();
    expect(refusalOf(null)).toBeNull();
    expect(refusalOf("CS012")).toBeNull();
  });
});

describe("no-show timing", () => {
  const job = { scheduled_window: "2026-12-10T13:00:00Z" };
  it("is too early until the arrival window starts", () => {
    expect(noShowTooEarly(job, Date.parse("2026-12-07T13:00:00Z"))).toBe(true);
    expect(noShowTooEarly(job, Date.parse("2026-12-10T12:59:59Z"))).toBe(true);
    expect(noShowTooEarly(job, Date.parse("2026-12-10T13:00:00Z"))).toBe(false);
    expect(noShowTooEarly(job, Date.parse("2026-12-11T13:00:00Z"))).toBe(false);
  });
  it("says when it starts, in Detroit time", () => {
    expect(windowStartLabel(job.scheduled_window)).toBe("Thu, Dec 10 at 8:00 AM");
  });
});

describe("photos needed before submitting", () => {
  const rooms = [
    { id: "r1", room_name: "Kitchen", crew_before_photo_url: "b.jpg", crew_after_photo_url: "a.jpg" },
    { id: "r2", room_name: "Bathroom 1", crew_before_photo_url: null, crew_after_photo_url: "a.jpg" },
    { id: "r3", room_name: "Living room", crew_before_photo_url: null, crew_after_photo_url: null },
  ];
  const none = () => false;

  it("first submit needs both photos in every room", () => {
    const m = missingPhotos(rooms, none, "in_progress");
    expect(m.before.map((r) => r.room_name)).toEqual(["Bathroom 1", "Living room"]);
    expect(m.after.map((r) => r.room_name)).toEqual(["Living room"]);
  });

  it("an extra Before shot of the room counts", () => {
    expect(missingPhotos(rooms, (id) => id === "r2", "in_progress").before.map((r) => r.id)).toEqual(["r3"]);
  });

  it("a touch-up re-submit only needs the After photos", () => {
    expect(missingPhotos(rooms, none, "touch_up")).toMatchObject({ before: [] });
    expect(missingPhotos(rooms, none, "touch_up").after).toHaveLength(1);
  });

  it("hint lines", () => {
    expect(photoHint("Before", rooms.slice(1))).toBe("Before photo needed: Bathroom 1, Living room");
    expect(photoHint("After", [])).toBeNull();
  });
});
