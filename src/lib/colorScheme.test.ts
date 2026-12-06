import { describe, expect, it } from "vitest";
import { COLOR_MODE_BOOT_SCRIPT, isColorMode, resolveDark } from "./colorScheme";

describe("resolveDark", () => {
  it("follows an explicit choice whatever the device says", () => {
    expect(resolveDark("dark", false)).toBe(true);
    expect(resolveDark("light", true)).toBe(false);
  });
  it("follows the device on system", () => {
    expect(resolveDark("system", true)).toBe(true);
    expect(resolveDark("system", false)).toBe(false);
  });
});

describe("isColorMode", () => {
  it("accepts only the three modes", () => {
    for (const m of ["light", "dark", "system"]) expect(isColorMode(m)).toBe(true);
    for (const m of ["Dark", "", null, undefined, "auto"]) expect(isColorMode(m)).toBe(false);
  });
});

describe("COLOR_MODE_BOOT_SCRIPT", () => {
  it("is valid JavaScript", () => {
    expect(() => new Function(COLOR_MODE_BOOT_SCRIPT)).not.toThrow();
  });
});
