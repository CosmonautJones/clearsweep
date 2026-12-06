import { describe, expect, it } from "vitest";
import { COLOR_MODE_BOOT_SCRIPT, isColorMode, resolveDark } from "./colorMode";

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

describe("boot scripts read by the root layout", () => {
  // The layout is a Server Component: a boot script imported from a "use client" module arrives as a
  // client reference, not text, and the inline <script> then holds a function that throws.
  it("come from plain modules, not client modules", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["src/lib/colorMode.ts", "src/lib/themeList.ts"]) {
      expect(readFileSync(f, "utf8")).not.toMatch(/^\s*["']use client["']/);
    }
  });
  it("are strings", async () => {
    const { THEME_BOOT_SCRIPT } = await import("./themeList");
    expect(typeof THEME_BOOT_SCRIPT).toBe("string");
    expect(typeof COLOR_MODE_BOOT_SCRIPT).toBe("string");
    expect(COLOR_MODE_BOOT_SCRIPT).toContain('classList.add("dark")');
    expect(() => new Function(THEME_BOOT_SCRIPT)).not.toThrow();
  });
});
