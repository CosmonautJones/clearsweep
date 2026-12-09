import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyTwilioSignature } from "@/lib/notify/twilioSignature";

describe("verifyTwilioSignature", () => {
  const token = "test_twilio_auth_token_12345";
  const url = "https://clearsweep-live.vercel.app/api/twilio/webhook";

  function sign(u: string, params: URLSearchParams, secret: string) {
    const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    let data = u;
    for (const [k, v] of entries) data += k + v;
    return createHmac("sha1", secret).update(data, "utf8").digest("base64");
  }

  it("accepts a valid Twilio HMAC-SHA1 signature", () => {
    const params = new URLSearchParams({ From: "+17345551234", Body: "STOP", MessageSid: "SM123" });
    const sig = sign(url, params, token);
    expect(verifyTwilioSignature(url, params, sig, token)).toBe(true);
  });

  it("rejects a tampered body, wrong secret, or missing signature", () => {
    const params = new URLSearchParams({ From: "+17345551234", Body: "STOP" });
    const sig = sign(url, params, token);
    expect(verifyTwilioSignature(url, new URLSearchParams({ From: "+17345551234", Body: "START" }), sig, token)).toBe(false);
    expect(verifyTwilioSignature(url, params, sig, "wrong_token")).toBe(false);
    expect(verifyTwilioSignature(url, params, null, token)).toBe(false);
    expect(verifyTwilioSignature(url, params, "not-valid-sig", token)).toBe(false);
  });
});
