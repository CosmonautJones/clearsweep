import { describe, expect, it } from "vitest";
import { notificationPath, notificationTarget } from "./paths";

const JOB = "0b9f6c1e-52a4-4a53-9d3a-0e1f6f2a7c11";

describe("notificationPath", () => {
  it("routes to the job by role", () => {
    expect(notificationPath("customer", JOB)).toBe(`/customer/jobs/${JOB}`);
    expect(notificationPath("crew", JOB)).toBe(`/crew/jobs/${JOB}`);
    expect(notificationPath("owner", JOB)).toBe(`/owner/jobs?job=${JOB}`);
  });
  it("falls back to the role's home without a job", () => {
    expect(notificationPath("customer", null)).toBe("/customer");
    expect(notificationPath("crew", undefined)).toBe("/crew");
    expect(notificationPath("owner", "")).toBe("/owner");
    expect(notificationPath(null, null)).toBe("/customer");
  });
  it("never builds a path from something that isn't an id", () => {
    for (const bad of ["../../login", "a/b", "x?y=1", "//evil.example", "a b", "x".repeat(65)]) {
      expect(notificationPath("customer", bad)).toBe("/customer");
      expect(notificationPath("owner", bad)).toBe("/owner");
    }
  });
});

describe("notificationTarget", () => {
  it("is the job path, or null when there is nothing to open", () => {
    expect(notificationTarget("crew", JOB)).toBe(`/crew/jobs/${JOB}`);
    expect(notificationTarget("owner", JOB)).toBe(`/owner/jobs?job=${JOB}`);
    expect(notificationTarget("customer", null)).toBeNull();
    expect(notificationTarget(undefined, JOB)).toBeNull();
    expect(notificationTarget("customer", "../x")).toBeNull();
  });
});
