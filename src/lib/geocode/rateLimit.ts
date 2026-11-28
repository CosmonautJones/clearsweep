/**
 * Fixed-window, in-memory request limiter (per server instance).
 * Good enough to stop one signed-in account from burning the geocoding quota.
 */
export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 5000,
  ) {}

  /** Records a request. Returns 0 when allowed, otherwise the seconds until the window resets. */
  check(key: string, now = Date.now()): number {
    const hit = this.hits.get(key);
    if (!hit || now - hit.start >= this.windowMs) {
      if (this.hits.size >= this.maxKeys) this.prune(now);
      this.hits.set(key, { start: now, count: 1 });
      return 0;
    }
    if (hit.count >= this.limit) return Math.max(1, Math.ceil((hit.start + this.windowMs - now) / 1000));
    hit.count += 1;
    return 0;
  }

  private prune(now: number) {
    for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
    // Still full of live windows: drop the oldest entries rather than grow without bound.
    while (this.hits.size >= this.maxKeys) {
      const first = this.hits.keys().next();
      if (first.done) break;
      this.hits.delete(first.value);
    }
  }
}
