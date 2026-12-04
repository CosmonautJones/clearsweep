import { describe, expect, it } from "vitest";
import { dispatchConfigFromEnv, vapidSubject } from "./config";

const ORIGIN = "https://clearsweep.example";

describe("dispatchConfigFromEnv", () => {
  it("turns both channels off when nothing is set and links to the request origin", () => {
    expect(dispatchConfigFromEnv({}, ORIGIN)).toEqual({ appUrl: ORIGIN, vapid: null, email: null, sms: null });
  });
  it("needs both VAPID keys and a valid subject for push", () => {
    const keys = { NEXT_PUBLIC_VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" };
    expect(dispatchConfigFromEnv({ ...keys, VAPID_SUBJECT: "mailto:ops@example.com" }, ORIGIN).vapid).toEqual({
      publicKey: "pub",
      privateKey: "priv",
      subject: "mailto:ops@example.com",
    });
    expect(dispatchConfigFromEnv(keys, ORIGIN).vapid?.subject).toBe(ORIGIN);
    expect(dispatchConfigFromEnv({ ...keys, VAPID_SUBJECT: "ops@example.com" }, "http://localhost:3000").vapid).toBeNull();
    expect(dispatchConfigFromEnv({ NEXT_PUBLIC_VAPID_PUBLIC_KEY: "pub" }, ORIGIN).vapid).toBeNull();
    expect(dispatchConfigFromEnv({ VAPID_PRIVATE_KEY: "priv" }, ORIGIN).vapid).toBeNull();
    expect(dispatchConfigFromEnv({ ...keys, VAPID_PRIVATE_KEY: "  " }, ORIGIN).vapid).toBeNull();
  });
  it("needs both the Resend key and a from address for email", () => {
    expect(dispatchConfigFromEnv({ RESEND_API_KEY: "re_x", NOTIFY_FROM_EMAIL: "ClearSweep <hi@example.com>" }, ORIGIN).email).toEqual({
      apiKey: "re_x",
      from: "ClearSweep <hi@example.com>",
    });
    expect(dispatchConfigFromEnv({ RESEND_API_KEY: "re_x" }, ORIGIN).email).toBeNull();
    expect(dispatchConfigFromEnv({ NOTIFY_FROM_EMAIL: "hi@example.com" }, ORIGIN).email).toBeNull();
  });
  it("prefers APP_URL and trims trailing slashes", () => {
    expect(dispatchConfigFromEnv({ APP_URL: "https://app.example.com/ " }, ORIGIN).appUrl).toBe("https://app.example.com");
  });
});

describe("vapidSubject", () => {
  it("accepts mailto: and https: only", () => {
    expect(vapidSubject("mailto:a@b.co", "http://x")).toBe("mailto:a@b.co");
    expect(vapidSubject(null, "https://x.example")).toBe("https://x.example");
    expect(vapidSubject("http://x.example", "http://y.example")).toBeNull();
  });
});
