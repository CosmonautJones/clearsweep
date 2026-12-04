import { describe, expect, it } from "vitest";
import { demoViewer, isDemoEmail, parseCast } from "./demoCast";

const SEATS = { customer: { email: "customer@clearsweep.demo" }, crew: { email: "crew@clearsweep.demo" } };
const person = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  email: "sim+903@clearsweep.demo",
  name: "Dana Whitfield",
  role: "crew",
  tag: "busiest_cleaner",
  description: "Cleaner · 116 cleans · 3 on the calendar · 4.8★",
  signin_ready: true,
  ...over,
});

describe("parseCast", () => {
  it("reads a person as the database sends them", () => {
    expect(parseCast([person()])).toEqual([
      { id: "p1", email: "sim+903@clearsweep.demo", name: "Dana Whitfield", role: "crew", tag: "busiest_cleaner", description: "Cleaner · 116 cleans · 3 on the calendar · 4.8★" },
    ]);
  });

  it("an empty or missing cast is an empty list (the section is hidden)", () => {
    expect(parseCast([])).toEqual([]);
    expect(parseCast(null)).toEqual([]);
    expect(parseCast({ message: "Not available on a live site" })).toEqual([]);
  });

  it("leaves out people who can't be signed in to", () => {
    expect(parseCast([person({ signin_ready: false }), person({ id: "p2", email: "sim+2@clearsweep.demo", signin_ready: "true" })])).toEqual([]);
  });

  it("only ever offers demo addresses, and each once", () => {
    const cast = parseCast([person({ email: "real.person@gmail.com" }), person(), person({ id: "dup" }), person({ id: "p3", email: "SIM+7@ClearSweep.demo", role: "customer", tag: "plan_member" })]);
    expect(cast.map((c) => c.email)).toEqual(["sim+903@clearsweep.demo", "sim+7@clearsweep.demo"]);
  });

  it("drops rows without a name or with a role the picker has no home for", () => {
    expect(parseCast([person({ name: " " }), person({ role: "owner" }), person({ id: "" }), "junk", null])).toEqual([]);
  });

  it("tolerates an unknown tag and a missing description", () => {
    expect(parseCast([person({ tag: "vip", description: null })])[0]).toMatchObject({ tag: null, description: "Cleaner" });
    expect(parseCast([person({ role: "customer", description: "" })])[0].description).toBe("Customer");
  });

  it("never lists more than twelve", () => {
    expect(parseCast(Array.from({ length: 20 }, (_, i) => person({ id: `p${i}`, email: `sim+${i}@clearsweep.demo` })))).toHaveLength(12);
  });
});

describe("demoViewer", () => {
  it("a seat is matched on its own address", () => {
    expect(demoViewer("crew@clearsweep.demo", SEATS)).toEqual({ kind: "seat", seat: "crew" });
    expect(demoViewer("Customer@ClearSweep.demo", SEATS)).toEqual({ kind: "seat", seat: "customer" });
  });
  it("any other demo address is a simulated person, even one with a seat's role", () => {
    expect(demoViewer("sim+903@clearsweep.demo", SEATS)).toEqual({ kind: "simulated" });
  });
  it("anyone else is neither", () => {
    expect(demoViewer("me@example.com", SEATS)).toEqual({ kind: "other" });
    expect(demoViewer(null, SEATS)).toEqual({ kind: "other" });
    expect(isDemoEmail("x@clearsweep.demo.evil.com")).toBe(false);
  });
});
