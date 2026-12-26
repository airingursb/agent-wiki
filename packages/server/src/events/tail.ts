import type { Db } from "../db/connect.js";

/**
 * Wakes waiting event streams when the outbox grows (§15.2). One poller per
 * app, running only while some stream waits: it reads `MAX(seq)` every
 * `pollMs` and resolves every waiter when it goes up. Polling the table (not
 * an in-process signal) also sees events written by another server process.
 * Several instances behind a load balancer use LISTEN/NOTIFY in v0.5 (D36).
 */
export class OutboxTail {
  private waiters = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seen = -1;

  constructor(
    private readonly db: Db,
    private readonly pollMs: number,
  ) {}

  /** The newest seq seen so far, -1 before the first look. */
  get head(): number {
    return this.seen;
  }

  /** Resolves when the outbox passes `seq`, after `ms`, or on `signal`; true when it grew. */
  wait(seq: number, ms: number, signal: AbortSignal): Promise<boolean> {
    if (this.seen > seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (grew: boolean) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        this.waiters.delete(wake);
        resolve(grew);
      };
      const wake = () => {
        if (this.seen > seq) done(true);
      };
      const onAbort = () => done(false);
      const timeout = setTimeout(() => done(false), ms);
      signal.addEventListener("abort", onAbort);
      this.waiters.add(wake);
      this.schedule();
    });
  }

  private schedule() {
    if (this.timer || this.waiters.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, this.pollMs);
  }

  private async poll() {
    try {
      const row = await this.db.kysely
        .selectFrom("events")
        .select((eb) => eb.fn.max("seq").as("seq"))
        .executeTakeFirst();
      const seq = Number(row?.seq ?? 0);
      if (seq > this.seen) {
        this.seen = seq;
        for (const w of [...this.waiters]) w();
      }
    } catch {
      // A failed poll is retried on the next tick; streams keep their own timeouts.
    }
    this.schedule();
  }
}

/** The newest event's seq (0 when there are none). */
export async function latestSeq(db: Db): Promise<number> {
  const row = await db.kysely
    .selectFrom("events")
    .select((eb) => eb.fn.max("seq").as("seq"))
    .executeTakeFirst();
  return Number(row?.seq ?? 0);
}
