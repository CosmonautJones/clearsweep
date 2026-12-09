import { describe, expect, it } from "vitest";
import { cleanCode, codeReady, groupSecret, mfaErrorMessage, needsSecondStep } from "./mfa";

describe("needsSecondStep", () => {
  it("asks for a code only when a verified factor exists and the session is still aal1", () => {
    expect(needsSecondStep({ currentLevel: "aal1", nextLevel: "aal2" })).toBe(true);
    expect(needsSecondStep({ currentLevel: "aal2", nextLevel: "aal2" })).toBe(false);
    expect(needsSecondStep({ currentLevel: "aal1", nextLevel: "aal1" })).toBe(false);
    expect(needsSecondStep(null)).toBe(false);
  });
});

describe("codes and secrets", () => {
  it("keeps six digits and drops spaces", () => {
    expect(cleanCode("123 456")).toBe("123456");
    expect(cleanCode("12-34-56-78")).toBe("123456");
    expect(codeReady("123 45")).toBe(false);
    expect(codeReady(" 123456 ")).toBe(true);
  });
  it("groups a secret in fours", () => {
    expect(groupSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(groupSecret("ABCDE")).toBe("ABCD E");
  });
  it("explains common failures plainly", () => {
    expect(mfaErrorMessage("Invalid TOTP code entered")).toMatch(/newest one/);
    expect(mfaErrorMessage("Too many requests")).toMatch(/Wait a minute/);
    expect(mfaErrorMessage(undefined)).toMatch(/Try again/);
  });
});
