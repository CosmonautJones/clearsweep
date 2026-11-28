import { describe, expect, it } from "vitest";
import { generateVAPIDKeys } from "web-push";
import { badgeLabel, detectPushSupport, isIos, isMissingSchema, pushStateFor, urlBase64ToUint8Array, vapidKeyBytes, type PushEnvironment } from "./inbox";

describe("isMissingSchema", () => {
  it("recognises a missing table or function", () => {
    for (const code of ["PGRST205", "42P01", "PGRST202", "42883"]) expect(isMissingSchema({ code, message: "x" })).toBe(true);
  });
  it("doesn't swallow other failures", () => {
    for (const e of [{ code: "42501" }, { code: "PGRST301" }, new Error("Failed to fetch"), null, undefined, "PGRST205"]) expect(isMissingSchema(e)).toBe(false);
  });
});

describe("badgeLabel", () => {
  it("caps at 9+", () => {
    expect([0, -1, NaN, 1, 9, 10, 250].map(badgeLabel)).toEqual(["", "", "", "1", "9", "9+", "9+"]);
  });
});

describe("VAPID key decoding", () => {
  it("decodes base64url with - and _ and without padding", () => {
    expect([...urlBase64ToUint8Array("-_-_")]).toEqual([251, 255, 191]);
    expect([...urlBase64ToUint8Array("AQID")]).toEqual([1, 2, 3]);
    expect([...urlBase64ToUint8Array("AQI")]).toEqual([1, 2]);
    expect([...urlBase64ToUint8Array("AQ==")]).toEqual([1]);
    expect(() => urlBase64ToUint8Array("a+b/")).toThrow();
    expect(() => urlBase64ToUint8Array("")).toThrow();
  });
  it("round-trips a real generated key", () => {
    const { publicKey } = generateVAPIDKeys();
    const bytes = vapidKeyBytes(publicKey)!;
    expect(bytes).toHaveLength(65);
    expect(Buffer.from(bytes).toString("base64url")).toBe(publicKey);
  });
  it("treats unset or malformed keys as unset", () => {
    for (const bad of [undefined, null, "", "not a key!", "AQID", generateVAPIDKeys().privateKey]) expect(vapidKeyBytes(bad)).toBeNull();
  });
});

describe("push support", () => {
  const base: PushEnvironment = {
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
    platform: "Linux armv81",
    maxTouchPoints: 5,
    standalone: false,
  };
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

  it("works in a normal browser tab on Android and desktop", () => {
    expect(detectPushSupport(base)).toBe("ok");
    expect(detectPushSupport({ ...base, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 0 })).toBe("ok");
  });
  it("asks iPhone and iPad Safari to add the app to the Home Screen first", () => {
    const tab = { ...base, userAgent: iphone, platform: "iPhone", hasPushManager: false, hasNotification: false };
    expect(isIos(tab)).toBe(true);
    expect(detectPushSupport(tab)).toBe("needs-install");
    expect(detectPushSupport({ ...base, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 5 })).toBe("needs-install");
  });
  it("works on iOS once launched from the Home Screen, unless the OS is too old", () => {
    expect(detectPushSupport({ ...base, userAgent: iphone, platform: "iPhone", standalone: true })).toBe("ok");
    expect(detectPushSupport({ ...base, userAgent: iphone, platform: "iPhone", standalone: true, hasPushManager: false })).toBe("unsupported");
  });
  it("is unsupported when any of the three APIs is missing", () => {
    expect(detectPushSupport({ ...base, hasServiceWorker: false })).toBe("unsupported");
    expect(detectPushSupport({ ...base, hasPushManager: false })).toBe("unsupported");
    expect(detectPushSupport({ ...base, hasNotification: false })).toBe("unsupported");
  });
  it("maps support, permission and subscription to the toggle state", () => {
    expect(pushStateFor("unsupported", "granted", true)).toBe("unsupported");
    expect(pushStateFor("needs-install", "default", false)).toBe("needs-install");
    expect(pushStateFor("ok", "denied", true)).toBe("denied");
    expect(pushStateFor("ok", "default", false)).toBe("off");
    expect(pushStateFor("ok", "granted", false)).toBe("off");
    expect(pushStateFor("ok", "default", true)).toBe("off");
    expect(pushStateFor("ok", "granted", true)).toBe("on");
  });
});
