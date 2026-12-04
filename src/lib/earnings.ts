// `crew_earnings_summary()` (0.8.1) → what the cleaner's Earnings screen shows. Pure; tested in earnings.test.ts.

export interface EarningsStats {
  total: number;
  clean: number;
  travel: number;
  tips: number;
  week: number;
  pending: number;
  count: number;
  avg: number;
}
export interface EarningsDay {
  /** Local midday of that day, so weekday names come out right in any time zone. */
  d: Date;
  total: number;
}
export interface EarningsSummary {
  stats: EarningsStats;
  /** Seven days, oldest first, today last. */
  days: EarningsDay[];
}

const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r2 = (v: number) => Math.round(v * 100) / 100;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function earningsFromSummary(raw: unknown, today = new Date()): EarningsSummary {
  const o = (raw ?? {}) as Record<string, unknown>;
  const count = Math.max(0, Math.floor(n(o.completed_count)));
  const total = r2(n(o.total));
  const sent = (Array.isArray(o.days) ? (o.days as { day?: unknown; total?: unknown }[]) : [])
    .map((x) => ({ m: DAY.exec(String(x?.day ?? "")), total: r2(n(x?.total)) }))
    .filter((x) => x.m)
    .map((x) => ({ d: new Date(Number(x.m![1]), Number(x.m![2]) - 1, Number(x.m![3]), 12), total: x.total }))
    .slice(-7);
  // The chart always has seven bars: an answer without days still draws an empty week ending today.
  const days =
    sent.length === 7
      ? sent
      : Array.from({ length: 7 }, (_, i) => {
          const d = new Date(today);
          d.setHours(12, 0, 0, 0);
          d.setDate(d.getDate() - (6 - i));
          return { d, total: 0 };
        });
  return {
    stats: { total, clean: r2(n(o.clean)), travel: r2(n(o.travel)), tips: r2(n(o.tips)), week: r2(n(o.week)), pending: r2(n(o.pending)), count, avg: count ? r2(total / count) : 0 },
    days,
  };
}
