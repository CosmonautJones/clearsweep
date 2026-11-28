import { describe, expect, it } from "vitest";
import { senderLabel } from "./chat";

const people = [
  { id: "cust", full_name: "Maria Chen", role: "customer" as const },
  { id: "crew", full_name: "Jordan Lee · Sparkle Squad", role: "crew" as const },
];

describe("senderLabel", () => {
  it("names the job's customer and cleaner from job_people", () => {
    expect(senderLabel("cust", people, false)).toBe("Maria Chen");
    expect(senderLabel("crew", people, false)).toBe("Jordan Lee");
  });
  it("calls anyone else BrightClean, so the owner's own name is never shown", () => {
    expect(senderLabel("owner-id", people, false)).toBe("BrightClean");
    expect(senderLabel("owner-id", [], false)).toBe("BrightClean");
  });
  it("tells the owner which role is speaking", () => {
    expect(senderLabel("cust", people, true)).toBe("Maria Chen · Customer");
    expect(senderLabel("crew", people, true)).toBe("Jordan Lee · Cleaner");
    expect(senderLabel("crew", [{ id: "crew", full_name: "", role: "crew" }], true)).toBe("Cleaner · Cleaner");
  });
});
