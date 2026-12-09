import { describe, expect, it } from "vitest";
import { attentionCount, attentionList, attentionRows, type AttentionJob } from "./attention";

const job = (id: string, extra: Partial<AttentionJob> = {}): AttentionJob => ({
  id,
  scheduled_window: "2026-12-08T14:00:00Z",
  address: "1 Main St",
  customer_name: "Ann",
  estimated_price: 200,
  ...extra,
});

describe("attentionList", () => {
  it("keeps well-formed rows and drops the rest", () => {
    expect(attentionList([job("a"), null, { id: 3 }, { id: "b" }, "x"])).toEqual([job("a")]);
  });
  it("treats anything that isn't an array as empty", () => {
    expect(attentionList(undefined)).toEqual([]);
    expect(attentionList({ id: "a" })).toEqual([]);
  });
});

describe("attentionCount", () => {
  it("uses the RPC count", () => expect(attentionCount(25, [1, 2])).toBe(25));
  it("is never smaller than the list", () => expect(attentionCount(1, [1, 2, 3])).toBe(3));
  it("ignores junk", () => {
    expect(attentionCount("nope", [])).toBe(0);
    expect(attentionCount(-4, [1])).toBe(1);
  });
});

describe("attentionRows", () => {
  it("puts late starts first, then missed, then upcoming", () => {
    const rows = attentionRows({ late_starts: [job("l")], missed_unfilled: [job("m")], unassigned_24h: [job("u")] });
    expect(rows.map((r) => r.kind)).toEqual(["late_start", "missed_unfilled", "unassigned_soon"]);
    expect(rows.map((r) => r.action)).toEqual(["Check in →", "Reschedule →", "Assign →"]);
  });
  it("names the cleaner on a late start when known", () => {
    const [r] = attentionRows({ late_starts: [job("l", { crew_name: " Bo " })], missed_unfilled: [], unassigned_24h: [] });
    expect(r.title).toBe("Not started · Ann · Bo");
  });
  it("falls back to Customer when the name is blank", () => {
    const [r] = attentionRows({ late_starts: [], missed_unfilled: [job("m", { customer_name: "  " })], unassigned_24h: [] });
    expect(r.title).toBe("Time passed, no cleaner · Customer");
  });
  it("caps the rows", () => {
    const many = Array.from({ length: 5 }, (_, i) => job(String(i)));
    expect(attentionRows({ late_starts: many, missed_unfilled: many, unassigned_24h: many }, 4)).toHaveLength(4);
    expect(attentionRows({ late_starts: many, missed_unfilled: [], unassigned_24h: [] }, 0)).toHaveLength(0);
  });
});
