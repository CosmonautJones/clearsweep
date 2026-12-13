import { describe, expect, it, vi } from "vitest";
import { describeServices, getQuote, listOpenTimes, requestBooking, type DoorDeps, type Rpc } from "./door";
import { decodeAssist } from "./link";

const now = () => new Date("2026-12-14T13:00:00Z"); // Monday 8 AM in Detroit

const rules = {
  currency: "USD",
  time_zone: "America/Detroit",
  max_days_ahead: 90,
  rush_hours: 24,
  rush_pct: 0.3,
  deposit_pct: 0.5,
  cancel_free_hours: 48,
  late_cancel_fee: 40,
  travel_free_miles: 10,
  travel_per_mile: 2.25,
  max_service_miles: 30,
};
const quote = {
  service: "deep",
  booking_type: "baseline_deep",
  lines: [
    { label: "Deep Clean base", amount: 475 },
    { label: "Flooring: carpet", amount: 63.7 },
  ],
  total: 805.81,
  deposit: 402.91,
  balance: 402.9,
  deposit_pct: 0.5,
  rush: false,
  rush_fee: 0,
  labor_hours: "9.0000000000000000",
  priced_window: null,
  rules,
  // Never returned by the database function; here to prove the door would drop it anyway.
  crew_payout: 300,
};

function deps(over: Partial<DoorDeps> = {}, rpcImpl?: Rpc) {
  const rpc = vi.fn<Rpc>(
    rpcImpl ??
      (async (fn) => ({ data: fn === "assistant_rules" ? rules : quote, error: null })),
  );
  return { rpc, origin: "https://app.example.com", now, ...over } as DoorDeps & { rpc: typeof rpc };
}

const home = { sqft: 1800, bedrooms: 3, bathrooms: 2, flooring: ["carpet"], condition: "moderate" };

describe("assistant door: services", () => {
  it("lists the services, windows and plain-language rules", async () => {
    const r = await describeServices(deps());
    expect(r.status).toBe(200);
    expect((r.body.services as { id: string }[]).map((s) => s.id)).toEqual(["deep", "move_out", "maintenance"]);
    expect((r.body.windows as unknown[]).length).toBe(4);
    const p = r.body.policies as Record<string, string>;
    expect(p.deposit).toContain("50%");
    expect(p.cancellation).toContain("48 hours");
    expect(p.travel).toContain("$2.25 a mile");
    expect(p.approval).toMatch(/Nothing is booked, held or charged/);
  });

  it("says the door isn't switched on when the database function is missing", async () => {
    const r = await describeServices(deps({}, async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } })));
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ error: { code: "not_ready" } });
  });

  it("hides database errors", async () => {
    const r = await describeServices(deps({}, async () => ({ data: null, error: { code: "XX000", message: "secret internals" } })));
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).not.toContain("secret");
  });
});

describe("assistant door: quote", () => {
  it("prices through the database and rounds what it shows", async () => {
    const d = deps();
    const r = await getQuote({ service: "deep", home }, d);
    expect(r.status).toBe(200);
    expect(d.rpc).toHaveBeenCalledWith("assistant_quote", {
      p_service: "deep",
      p_sqft: 1800,
      p_bedrooms: 3,
      p_bathrooms: 2,
      p_flooring: ["carpet"],
      p_condition: "moderate",
      p_window: null,
    });
    expect(r.body).toMatchObject({ total: 805.81, deposit_due_to_book: 402.91, balance_after_clean: 402.9, estimated_hours: 9, travel_fee_included: false, slot: null });
    expect(JSON.stringify(r.body)).not.toMatch(/crew_payout|_rules/);
  });

  it("prices maintenance as the Baseline Deep Clean a new customer books first", async () => {
    const d = deps();
    const r = await getQuote({ service: "maintenance", home }, d);
    expect(d.rpc.mock.calls[0][1]).toMatchObject({ p_service: "deep" });
    expect(r.body.service_priced).toBe("deep");
    expect((r.body.notes as string[])[0]).toMatch(/Baseline Deep Clean/);
  });

  it("passes a bookable window's start so the rush fee is right", async () => {
    const d = deps();
    const r = await getQuote({ service: "move_out", home, slot: { date: "2026-12-14", window: "afternoon" } }, d);
    expect(d.rpc).toHaveBeenLastCalledWith("assistant_quote", expect.objectContaining({ p_service: "move_out", p_window: "2026-12-14T19:00:00.000Z" }));
    expect(r.body.slot).toMatchObject({ date: "2026-12-14", window: "afternoon", open: true });
  });

  it("prices a closed window without a time and says so", async () => {
    const d = deps();
    const r = await getQuote({ service: "deep", home, slot: { date: "2026-12-14", window: "morning" } }, d);
    expect(d.rpc).toHaveBeenLastCalledWith("assistant_quote", expect.objectContaining({ p_window: null }));
    expect(r.body.slot).toMatchObject({ open: false });
    expect((r.body.notes as string[])[0]).toMatch(/can't be booked/);
  });

  it("refuses bad or unknown fields, naming them without echoing values", async () => {
    const d = deps();
    for (const bad of [
      {},
      { service: "standard", home },
      { service: "deep", home: { ...home, sqft: 10 } },
      { service: "deep", home: { ...home, bathrooms: 1.3 } },
      { service: "deep", home: { ...home, address: "12 Elm St" } },
      { service: "deep", home, email: "x@example.com" },
      { service: "deep", home, slot: { date: "tomorrow", window: "morning" } },
    ]) {
      const r = await getQuote(bad, d);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(JSON.stringify(r.body)).not.toMatch(/Elm|example\.com/);
    }
    expect(d.rpc).not.toHaveBeenCalled();
  });
});

describe("assistant door: open times", () => {
  it("lists windows up to the owner's horizon", async () => {
    const r = await listOpenTimes({ days: "3" }, deps());
    expect(r.status).toBe(200);
    expect((r.body.days as { date: string }[]).map((x) => x.date)).toEqual(["2026-12-14", "2026-12-15", "2026-12-16"]);
    expect(r.body.last_bookable_date).toBe("2027-03-14");
  });

  it("refuses more than 14 days", async () => {
    expect((await listOpenTimes({ days: 30 }, deps())).status).toBe(400);
  });
});

describe("assistant door: booking request", () => {
  const ask = { service: "deep", home, slot: { date: "2026-12-16", window: "midday" } };

  it("makes a link for the customer and books nothing", async () => {
    const d = deps();
    const r = await requestBooking(ask, d);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "awaiting_customer", booked: false });
    const url = new URL(r.body.approve_url as string);
    expect(url.origin).toBe("https://app.example.com");
    const code = url.pathname.split("/").pop();
    expect(decodeAssist(code)).toEqual({ service: "deep", home, slot: ask.slot });
    expect(r.body.message_for_customer).toContain(r.body.approve_url);
    expect(r.body.message_for_customer).toContain("50% deposit");
    // Only reads: the rules and the price. No write of any kind.
    expect(d.rpc.mock.calls.map((c) => c[0])).toEqual(["assistant_rules", "assistant_quote"]);
  });

  it("needs a time that can still be booked", async () => {
    const r = await requestBooking({ ...ask, slot: { date: "2026-12-14", window: "morning" } }, deps());
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: { code: "slot_unavailable" } });
    expect((await requestBooking({ service: "deep", home }, deps())).status).toBe(400);
  });

  it("makes no link when the app's own address isn't known", async () => {
    const r = await requestBooking(ask, deps({ origin: null }));
    expect(r.status).toBe(503);
  });
});
