import { describe, expect, it } from "vitest";
import { isAllowedPushEndpoint, isAllowedPushHost } from "./endpoints";

describe("isAllowedPushEndpoint", () => {
  it("accepts the real push services", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc:DEF_123-xyz",
      "https://fcm.googleapis.com:443/fcm/send/abc",
      "https://FCM.googleapis.com/fcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
      "https://web.push.apple.com/QGuS",
      "https://api.sandbox.push.apple.com/3/device/x",
      "https://wns2-by3p.notify.windows.com/w/?token=AwYAAAC%2f",
      "https://fcm.googleapis.com/" + "a".repeat(973),
    ])
      expect(isAllowedPushEndpoint(ok), ok).toBe(true);
  });

  it("refuses everything else", () => {
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "HTTPS://fcm.googleapis.com/x",
      "javascript:alert(1)",
      "https://push.example/a",
      "https://evil.example/fcm.googleapis.com",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/x",
      "https://2130706433/x",
      "https://[::1]/x",
      "https://localhost:6379/",
      "https://fcm.googleapis.com@evil.example/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://evil.example\\@fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://fcm.googleapis.com:80/x",
      "https://fcm.googleapis.com:/x",
      "https://fcm.googleapis.com./x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evilfcm.googleapis.com/x",
      "https://googleapis.com/x",
      "https://push.apple.com/x",
      "https://evilpush.apple.com/x",
      "https://a.push.apple.com.evil.example/x",
      "https://notify.windows.com/x",
      "https://fcm.googleapis.com%2eevil.example/x",
      "https://fcm.googleapis.com /x",
      "https://fcm.googleapis.com/a\nb",
      "https://fcm.googleapis.com/a\tb",
      "https:///x",
      "https://",
      "",
      "https://fcm.googleapis.com/" + "a".repeat(1000),
    ])
      expect(isAllowedPushEndpoint(bad), bad).toBe(false);
    for (const bad of [null, undefined, 42, {}, ["https://fcm.googleapis.com/x"]]) expect(isAllowedPushEndpoint(bad)).toBe(false);
  });
});

describe("isAllowedPushHost", () => {
  it("matches whole labels only", () => {
    expect(isAllowedPushHost("fcm.googleapis.com")).toBe(true);
    expect(isAllowedPushHost("web.push.apple.com")).toBe(true);
    expect(isAllowedPushHost("db5p.notify.windows.com")).toBe(true);
    expect(isAllowedPushHost("xfcm.googleapis.com")).toBe(false);
    expect(isAllowedPushHost(".push.apple.com")).toBe(false);
    expect(isAllowedPushHost("10.0.0.1")).toBe(false);
  });
});
