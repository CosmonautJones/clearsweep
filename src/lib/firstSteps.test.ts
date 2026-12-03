import { describe, expect, it } from "vitest";
import { badgeLabels, firstSteps, parseBadges, parseVetting } from "./firstSteps";

describe("owner first steps", () => {
  const fresh = { totalJobs: 0, ratesSavedBy: null, hubConfirmed: false, crewOrInvites: 0 };
  it("a brand-new business has all three, in order", () => {
    expect(firstSteps(fresh)).toEqual(["prices", "hub", "crew"]);
  });
  it("each step disappears once it is done", () => {
    expect(firstSteps({ ...fresh, ratesSavedBy: "owner-id" })).toEqual(["hub", "crew"]);
    expect(firstSteps({ ...fresh, hubConfirmed: true })).toEqual(["prices", "crew"]);
    expect(firstSteps({ ...fresh, crewOrInvites: 1 })).toEqual(["prices", "hub"]);
    expect(firstSteps({ totalJobs: 0, ratesSavedBy: "o", hubConfirmed: true, crewOrInvites: 2 })).toEqual([]);
  });
  it("never nags about the crew while the crew list is unknown", () => {
    expect(firstSteps({ ...fresh, crewOrInvites: null })).toEqual(["prices", "hub"]);
  });
  it("is gone for good once there is a job", () => {
    expect(firstSteps({ ...fresh, totalJobs: 1 })).toEqual([]);
  });
});

describe("cleaner vetting", () => {
  it("reads the checklist strictly: only true is true, cleared needs ID and background", () => {
    expect(parseVetting({ id_checked: true, background_checked: true, insured: false, note: " ", checked_at: "2026-12-03T12:00:00Z", cleared: false })).toEqual({
      id_checked: true,
      background_checked: true,
      insured: false,
      note: null,
      checked_at: "2026-12-03T12:00:00Z",
      cleared: true,
    });
    expect(parseVetting({ id_checked: "true", background_checked: 1, insured: true, cleared: true })?.cleared).toBe(false);
    expect(parseVetting(undefined)).toBeUndefined();
    expect(parseVetting(null)).toBeUndefined();
  });
  it("shows a customer only the checks that are true, and nothing when there are none", () => {
    expect(parseBadges(null)).toBeNull();
    expect(parseBadges({ id_checked: false, background_checked: false, insured: false })).toBeNull();
    const b = parseBadges({ id_checked: true, background_checked: true, insured: false, checked_at: "2026-12-01T00:00:00Z", note: "private" });
    expect(b).toEqual({ id_checked: true, background_checked: true, insured: false, checked_at: "2026-12-01T00:00:00Z" });
    expect(badgeLabels(b)).toEqual(["ID checked", "Background checked"]);
    expect(badgeLabels({ id_checked: false, background_checked: false, insured: true })).toEqual(["Insured"]);
    expect(badgeLabels(null)).toEqual([]);
  });
});
