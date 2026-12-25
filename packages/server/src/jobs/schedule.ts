/**
 * Schedules the hourly `cleanup` job (§4.5). Every instance enqueues the
 * current hour's key (`cleanup:2026-12-25T10`, UTC) on start and then once a
 * minute; the key is unique, so however many instances do it, each hour runs
 * once. A key per hour, not one fixed key, because re-enqueueing a key whose
 * job is `done` or `failed` does nothing (§4.5).
 */
import type { Db } from "../db/connect.js";
import { type Clock, readCtx } from "../store/tx.js";
import { CLEANUP_JOB } from "./cleanup.js";
import { enqueueJob } from "./queue.js";

/** `cleanup:YYYY-MM-DDTHH` for the UTC hour `at` falls in. */
export function cleanupKey(at: number): string {
  return `${CLEANUP_JOB}:${new Date(at).toISOString().slice(0, 13)}`;
}

/** Enqueues this hour's cleanup; returns whether this call created it. */
export async function scheduleCleanup(db: Db, clock: Clock): Promise<boolean> {
  const ctx = readCtx(db, clock);
  const { created } = await enqueueJob(ctx, { type: CLEANUP_JOB, key: cleanupKey(ctx.now()) });
  return created;
}

export interface CleanupSchedulerOptions {
  db: Db;
  clock?: Clock;
  /** How often to check the hour. Default 1 min. */
  tickMs?: number;
  /** Called after a new hour's job was enqueued (to wake the worker). */
  onScheduled?: () => void;
  log?: (message: string) => void;
}

export class CleanupScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly clock: Clock;

  constructor(private readonly o: CleanupSchedulerOptions) {
    this.clock = o.clock ?? { now: Date.now };
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? 60_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Enqueues this hour's job unless it exists. Never throws. */
  async tick(): Promise<void> {
    try {
      if (await scheduleCleanup(this.o.db, this.clock)) this.o.onScheduled?.();
    } catch (err) {
      this.o.log?.(`jobs: could not schedule cleanup: ${(err as Error).message}`);
    }
  }
}
