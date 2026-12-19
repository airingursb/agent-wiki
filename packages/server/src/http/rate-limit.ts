import { AwikiError } from "@awiki/core";
import type { Clock } from "../store/tx.js";

/**
 * In-process fixed-window counter. Enough for one server process (§4.6
 * stage 1); a shared limiter comes with multi-instance deployments.
 */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly o: { limit: number; windowMs: number },
    private readonly clock: Clock = { now: Date.now },
  ) {}

  private window(key: string) {
    const now = this.clock.now();
    let w = this.hits.get(key);
    if (!w || now - w.start >= this.o.windowMs) {
      w = { start: now, count: 0 };
      this.hits.set(key, w);
    }
    if (this.hits.size > 10_000) this.sweep(now);
    return w;
  }

  /** Throws `429 rate_limited` (with `retry_after_ms`) when the key is over the limit. */
  check(key: string): void {
    const w = this.window(key);
    if (w.count >= this.o.limit) {
      const retry = Math.max(1, w.start + this.o.windowMs - this.clock.now());
      throw new AwikiError("rate_limited", "Too many attempts.", {
        hint: `Wait ${Math.ceil(retry / 1000)} s and try again.`,
        details: { retry_after_ms: retry },
      });
    }
  }

  hit(key: string): void {
    this.window(key).count += 1;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private sweep(now: number) {
    for (const [k, w] of this.hits) if (now - w.start >= this.o.windowMs) this.hits.delete(k);
  }
}
