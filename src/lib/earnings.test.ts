import { describe, expect, it } from "vitest";
import { earningsFromSummary } from "./earnings";

const days = Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${28 + i > 30 ? String(28 + i - 30).padStart(2, "0") : 28 + i}`.replace(/^2026-11-0/, "2026-12-0"), total: i === 6 ? 157.5 : 0 }));

describe("earningsFromSummary", () => {
  it("reads the sums and works out the average", () => {
    const s = earningsFromSummary({ total: 8123.4, clean: 7800, travel: 123.4, tips: 200, week: 512, pending: 157.78, completed_count: 116, pending_count: 1, days });
    expect(s.stats).toEqual({ total: 8123.4, clean: 7800, travel: 123.4, tips: 200, week: 512, pending: 157.78, count: 116, avg: 70.03 });
  });

  it("keeps the seven days in order, today last", () => {
    const s = earningsFromSummary({ days });
    expect(s.days).toHaveLength(7);
    expect(s.days[0].d.getDate()).toBe(28);
    expect(s.days[6]).toMatchObject({ total: 157.5 });
    expect(s.days[6].d.getMonth()).toBe(11); // December
    expect(s.days[6].d.getDate()).toBe(4);
  });

  it("numbers sent as text still count, and nothing divides by zero", () => {
    const s = earningsFromSummary({ total: "50.10", completed_count: "0" });
    expect(s.stats).toMatchObject({ total: 50.1, count: 0, avg: 0 });
  });

  it("an answer without days draws an empty week ending today", () => {
    const s = earningsFromSummary(null, new Date(2026, 11, 4, 9));
    expect(s.days.map((d) => d.total)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(s.days[6].d.getDate()).toBe(4);
    expect(s.days[0].d.getDate()).toBe(28);
  });
});
