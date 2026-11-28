import { describe, expect, it } from "vitest";
import { isDeliverableAddress, isDemoAddress, selectChannels } from "./channels";

const all = { push: true, email: true };
const on = { notify_push: true, notify_email: true };

describe("selectChannels", () => {
  it("uses every listed channel when the recipient allows it and the server is configured", () => {
    expect(selectChannels({ channels: ["inapp", "push", "email"] }, on, all)).toEqual({ push: true, email: true });
  });
  it("only uses channels the notification lists", () => {
    expect(selectChannels({ channels: ["inapp", "push"] }, on, all)).toEqual({ push: true, email: false });
    expect(selectChannels({ channels: ["inapp", "email"] }, on, all)).toEqual({ push: false, email: true });
    expect(selectChannels({ channels: ["inapp"] }, on, all)).toEqual({ push: false, email: false });
    expect(selectChannels({ channels: [] }, on, all)).toEqual({ push: false, email: false });
    expect(selectChannels({ channels: null }, on, all)).toEqual({ push: false, email: false });
  });
  it("respects notify_push and notify_email", () => {
    const n = { channels: ["inapp", "push", "email"] };
    expect(selectChannels(n, { notify_push: false, notify_email: true }, all)).toEqual({ push: false, email: true });
    expect(selectChannels(n, { notify_push: true, notify_email: false }, all)).toEqual({ push: true, email: false });
    expect(selectChannels(n, { notify_push: false, notify_email: false }, all)).toEqual({ push: false, email: false });
  });
  it("treats a missing preference as on (the column default)", () => {
    expect(selectChannels({ channels: ["push", "email"] }, {}, all)).toEqual({ push: true, email: true });
    expect(selectChannels({ channels: ["push", "email"] }, { notify_push: null, notify_email: null }, all)).toEqual({ push: true, email: true });
  });
  it("skips channels the server has no keys for", () => {
    const n = { channels: ["push", "email"] };
    expect(selectChannels(n, on, { push: false, email: true })).toEqual({ push: false, email: true });
    expect(selectChannels(n, on, { push: true, email: false })).toEqual({ push: true, email: false });
  });
  it("sends nothing when the profile is gone", () => {
    expect(selectChannels({ channels: ["push", "email"] }, null, all)).toEqual({ push: false, email: false });
    expect(selectChannels({ channels: ["push", "email"] }, undefined, all)).toEqual({ push: false, email: false });
  });
});

describe("addresses", () => {
  it("spots demo addresses in any case", () => {
    expect(isDemoAddress("customer@clearsweep.demo")).toBe(true);
    expect(isDemoAddress("Owner@ClearSweep.DEMO")).toBe(true);
    expect(isDemoAddress("crew@clearsweep.demo ")).toBe(true);
    expect(isDemoAddress("someone@clearsweep.demo.example.com")).toBe(false);
    expect(isDemoAddress("jo@example.com")).toBe(false);
    expect(isDemoAddress(null)).toBe(false);
  });
  it("only lets real-looking, non-demo addresses through", () => {
    expect(isDeliverableAddress("jo@example.com")).toBe(true);
    expect(isDeliverableAddress("customer@clearsweep.demo")).toBe(false);
    for (const bad of [null, undefined, "", "jo", "jo@", "@example.com", "jo@example", "a b@example.com", "jo@example.com,evil@example.com", "<jo@example.com>"])
      expect(isDeliverableAddress(bad)).toBe(false);
  });
});
