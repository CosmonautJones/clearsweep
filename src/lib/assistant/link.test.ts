import { describe, expect, it } from "vitest";
import { ASSIST_PATH, MAX_CODE_LENGTH, assistPath, dayKeyOf, decodeAssist, encodeAssist, type AssistPrefill } from "./link";

const full: AssistPrefill = {
  service: "deep",
  home: { sqft: 1800, bedrooms: 3, bathrooms: 2.5, flooring: ["carpet", "hardwood"], condition: "heavy" },
  slot: { date: "2026-12-18", window: "afternoon" },
};

const pack = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const base = { v: 1, s: "deep", sq: 1800, bd: 3, ba: 2, fl: [], c: "moderate" };

describe("assistant booking link", () => {
  it("round-trips everything the assistant sent", () => {
    expect(decodeAssist(encodeAssist(full))).toEqual(full);
    expect(decodeAssist(encodeAssist({ ...full, slot: null }))).toEqual({ ...full, slot: null });
  });

  it("is a short path the sign-in redirect keeps (letters, digits, - and _ only)", () => {
    const path = assistPath({ ...full, home: { ...full.home, flooring: ["hardwood", "vinyl", "carpet", "tile", "stone"] } });
    expect(path.startsWith(`${ASSIST_PATH}/`)).toBe(true);
    expect(path).toMatch(/^\/customer\/book\/assist\/[A-Za-z0-9_-]+$/);
    expect(path.length).toBeLessThanOrEqual(300);
    expect(path.length - ASSIST_PATH.length - 1).toBeLessThanOrEqual(MAX_CODE_LENGTH);
  });

  it("drops repeated floor types", () => {
    const code = encodeAssist({ ...full, home: { ...full.home, flooring: ["tile", "tile"] } });
    expect(decodeAssist(code)?.home.flooring).toEqual(["tile"]);
  });

  it("refuses anything that isn't a well-formed code, without throwing", () => {
    for (const bad of [null, undefined, "", "!!!", "a".repeat(MAX_CODE_LENGTH + 1), "e30", pack([1]), pack("x")]) expect(decodeAssist(bad)).toBeNull();
    expect(decodeAssist(Buffer.from([0xff, 0xfe, 0x00]).toString("base64url"))).toBeNull();
  });

  it("refuses values outside the door's limits and extra fields", () => {
    expect(decodeAssist(pack(base))).not.toBeNull();
    for (const patch of [
      { v: 2 },
      { s: "standard" },
      { sq: 299 },
      { sq: 25001 },
      { sq: 1200.5 },
      { bd: -1 },
      { ba: 2.25 },
      { ba: "2" },
      { fl: ["marble"] },
      { fl: ["tile", "tile", "tile", "tile", "tile", "tile"] },
      { c: "filthy" },
      { d: "2026-12-18" },
      { w: "morning" },
      { d: "Dec 18", w: "morning" },
      { d: "2026-12-18", w: "night" },
      { address: "1 Main St" },
    ])
      expect(decodeAssist(pack({ ...base, ...patch })), JSON.stringify(patch)).toBeNull();
  });

  it("carries no address, name or price", () => {
    const text = Buffer.from(encodeAssist(full), "base64url").toString();
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["ba", "bd", "c", "d", "fl", "s", "sq", "v", "w"]);
  });

  it("turns an ISO date into the booking screen's day key", () => {
    expect(dayKeyOf("2026-12-03")).toBe("2026-12-3");
    expect(dayKeyOf("2027-01-10")).toBe("2027-1-10");
  });
});
