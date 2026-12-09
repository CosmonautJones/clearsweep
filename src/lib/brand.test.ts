import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BRAND_NAME,
  SPLASH_BOOT_SCRIPT,
  SPLASH_SEEN_KEY,
  shouldPlaySplash,
  splashFreezeAt,
  type SplashParam,
} from "./brand";

const base = { param: null as SplashParam, seen: false, automated: false, reducedMotion: false };

describe("shouldPlaySplash", () => {
  it("plays on a first visit", () => {
    expect(shouldPlaySplash(base)).toBe(true);
  });
  it("plays once per tab", () => {
    expect(shouldPlaySplash({ ...base, seen: true })).toBe(false);
  });
  it("stays out of the way of tests and of people who ask for less motion", () => {
    expect(shouldPlaySplash({ ...base, automated: true })).toBe(false);
    expect(shouldPlaySplash({ ...base, reducedMotion: true })).toBe(false);
  });
  it("reads ?splash=at:<seconds>, capped at the splash length", () => {
    expect(splashFreezeAt("at:1.4")).toBe(1.4);
    expect(splashFreezeAt("at:12")).toBe(3);
    expect(splashFreezeAt("at:")).toBeNull();
    expect(splashFreezeAt("on")).toBeNull();
    expect(shouldPlaySplash({ ...base, param: "at:2", seen: true, automated: true })).toBe(true);
  });
  it("?splash=on always plays it and ?splash=off never does", () => {
    expect(shouldPlaySplash({ param: "on", seen: true, automated: true, reducedMotion: true })).toBe(true);
    expect(shouldPlaySplash({ ...base, param: "off" })).toBe(false);
  });
});

/** Runs the inline boot script against a fake page and returns what it set on <html>. */
function boot(opts: { search?: string; seen?: boolean; webdriver?: boolean; reduced?: boolean }) {
  const dataset: Record<string, string> = {};
  const vars: Record<string, string> = {};
  const store = new Map<string, string>(opts.seen ? [[SPLASH_SEEN_KEY, "1"]] : []);
  const fn = new Function(
    "document",
    "location",
    "sessionStorage",
    "navigator",
    "window",
    "URLSearchParams",
    SPLASH_BOOT_SCRIPT,
  );
  fn(
    { documentElement: { dataset, style: { setProperty: (k: string, v: string) => (vars[k] = v) } } },
    { search: opts.search ?? "" },
    { getItem: (k: string) => store.get(k) ?? null },
    { webdriver: !!opts.webdriver },
    { matchMedia: () => ({ matches: !!opts.reduced }) },
    URLSearchParams,
  );
  return { splash: dataset.splash, freeze: dataset.splashFreeze, t: vars["--cs-splash-t"] };
}

describe("SPLASH_BOOT_SCRIPT", () => {
  it("agrees with shouldPlaySplash", () => {
    expect(boot({}).splash).toBe("play");
    expect(boot({ seen: true }).splash).toBe("skip");
    expect(boot({ webdriver: true }).splash).toBe("skip");
    expect(boot({ reduced: true }).splash).toBe("skip");
    expect(boot({ search: "?splash=on", seen: true, webdriver: true }).splash).toBe("play");
    expect(boot({ search: "?splash=off" }).splash).toBe("skip");
  });
  it("holds the animation on a moment with ?splash=at:<seconds>", () => {
    expect(boot({ search: "?splash=at:1.4", webdriver: true })).toEqual({ splash: "play", freeze: "1", t: "1.4s" });
    expect(boot({ search: "?splash=at:9" }).t).toBe("3s");
    expect(boot({ search: "?splash=at:soon" }).freeze).toBeUndefined();
  });
  it("comes from a plain module the Server Component layout can read as text", () => {
    expect(typeof SPLASH_BOOT_SCRIPT).toBe("string");
    expect(readFileSync("src/lib/brand.ts", "utf8")).not.toMatch(/^\s*["']use client["']/);
  });
});

describe("brand name", () => {
  it("is set in one place", () => {
    expect(BRAND_NAME).toBe("ScrubSite");
    expect(readFileSync("src/components/brand/Splash.tsx", "utf8")).not.toMatch(/ScrubSite|ScrubScene|ClearSweep/);
  });
});
