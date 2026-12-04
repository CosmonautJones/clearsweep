import { describe, expect, it, vi } from "vitest";
import { canText, sendSms, SMS_MAX_LENGTH, smsConfigFromEnv, smsText } from "./sms";

const SID = "AC" + "a".repeat(32);
const MG = "MG" + "b".repeat(32);

describe("smsConfigFromEnv", () => {
  it("is off unless the account, the token and a valid sender are all set", () => {
    expect(smsConfigFromEnv({})).toBeNull();
    expect(smsConfigFromEnv({ TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: "t" })).toBeNull();
    expect(smsConfigFromEnv({ TWILIO_ACCOUNT_SID: "nope", TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "+17345550100" })).toBeNull();
    expect(smsConfigFromEnv({ TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "734-555-0100" })).toBeNull();
    expect(smsConfigFromEnv({ TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: " t ", TWILIO_FROM_NUMBER: "+17345550100" })).toEqual({
      accountSid: SID,
      authToken: "t",
      from: "+17345550100",
      messagingServiceSid: null,
    });
  });
  it("prefers a Messaging Service (what A2P 10DLC uses)", () => {
    expect(smsConfigFromEnv({ TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "+17345550100", TWILIO_MESSAGING_SERVICE_SID: MG })).toEqual({
      accountSid: SID,
      authToken: "t",
      from: null,
      messagingServiceSid: MG,
    });
  });
});

describe("smsText", () => {
  it("names the business first and ends with how to stop", () => {
    expect(smsText("Reminder: clean tomorrow!", "Your  standard clean\nis at 9:00 AM.")).toBe(
      "ClearSweep: Reminder: clean tomorrow. Your standard clean is at 9:00 AM. Reply STOP to opt out.",
    );
  });
  it("never runs past two segments", () => {
    const t = smsText("Title", "x".repeat(1000));
    expect(t.length).toBeLessThanOrEqual(SMS_MAX_LENGTH);
    expect(t.endsWith("… Reply STOP to opt out.")).toBe(true);
  });
});

describe("canText", () => {
  const ok = { sms_phone: "+17345550188", sms_consent_at: "2026-12-04T00:00:00Z", sms_opted_out_at: null };
  it("needs a US number, consent and no STOP", () => {
    expect(canText(ok)).toBe(true);
    expect(canText({ ...ok, sms_consent_at: null })).toBe(false);
    expect(canText({ ...ok, sms_opted_out_at: "2026-12-04T01:00:00Z" })).toBe(false);
    expect(canText({ ...ok, sms_phone: "+447700900000" })).toBe(false);
    expect(canText(null)).toBe(false);
  });
});

describe("sendSms", () => {
  const config = { accountSid: SID, authToken: "secret", from: null, messagingServiceSid: MG };
  it("posts the form with basic auth and the service id", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 201 }));
    expect(await sendSms(config, "+17345550188", "hi", f as unknown as typeof fetch)).toEqual({ ok: true });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`${SID}:secret`).toString("base64")}`);
    expect(new URLSearchParams(String(init.body)).get("MessagingServiceSid")).toBe(MG);
  });
  it("reports Twilio's code, retries only rate limits and server errors", async () => {
    const answer = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch;
    expect(await sendSms(config, "+1", "hi", answer(400, { code: 21610, message: "Attempt to send to unsubscribed recipient" }))).toEqual({
      ok: false,
      reason: "400-21610",
      retryable: false,
      unsubscribed: true,
    });
    expect(await sendSms(config, "+1", "hi", answer(429, {}))).toMatchObject({ ok: false, retryable: true, unsubscribed: false });
    expect(await sendSms(config, "+1", "hi", answer(500, "oops"))).toMatchObject({ ok: false, reason: "500", retryable: true });
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await sendSms(config, "+1", "hi", down)).toEqual({ ok: false, reason: "network", retryable: false, unsubscribed: false });
  });
});
