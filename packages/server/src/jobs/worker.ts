/**
 * Runs jobs from the jobs table (§4.5).
 *
 * Claiming: one transaction picks the oldest ready job of a type this worker
 * has a handler for and marks it `running` with a lease (`locked_until`). On
 * Postgres the pick is `FOR UPDATE SKIP LOCKED`, so any number of instances
 * share the queue and never take the same row; on SQLite there is one worker
 * per process (concurrency 1) and the single connection serialises claims.
 * The update re-checks state and attempts, so a claim that lost a race is a
 * no-op on either engine.
 *
 * Leases: a running job's lease is renewed while its handler runs. A job whose
 * lease ran out (its instance died) is ready again; if that was its last
 * attempt, it is marked failed instead, so a job that kills its process
 * cannot loop forever.
 *
 * Failures: a handler that throws is retried after an exponential backoff
 * until `maxAttempts`; then the job is `failed`, with the last error and the
 * number of attempts kept on the row.
 *
 * Shutdown: `close` stops claiming and waits for running handlers. Past the
 * timeout it aborts them (`signal`) and puts their jobs back in the queue, so
 * no job is lost; jobs are idempotent (§4.5), so running one again is safe.
 */
import type { Db } from "../db/connect.js";
import type { JobsTable } from "../db/schema.js";
import { type Clock, transaction } from "../store/tx.js";

export interface JobRun {
  id: string;
  key: string;
  type: string;
  /** 1 on the first run. */
  attempt: number;
  /** Aborted when the server shuts down before the handler finished. */
  signal: AbortSignal;
}

export interface JobHandler {
  run(payload: unknown, job: JobRun): Promise<void>;
  /** Runs before the job is marked failed. Default 5. */
  maxAttempts?: number;
  /** Wait before attempt `attempt + 1`, after attempt `attempt` failed. Default: `defaultBackoff`. */
  backoffMs?: (attempt: number) => number;
}

export type JobHandlers = Record<string, JobHandler>;

export interface JobWorkerOptions {
  db: Db;
  handlers: JobHandlers;
  clock?: Clock;
  /** Jobs run at once. Postgres only; SQLite always runs one. Default 1. */
  concurrency?: number;
  /** How often an idle worker looks for jobs. Default 1 s. */
  pollMs?: number;
  /** How long a claim holds before another worker may take the job. Renewed while running. Default 5 min. */
  leaseMs?: number;
  log?: (message: string) => void;
}

export const DEFAULT_MAX_ATTEMPTS = 5;

/** 10 s, 20 s, 40 s, … capped at one hour. */
export function defaultBackoff(attempt: number): number {
  return Math.min(10_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
}

const MAX_ERROR_LENGTH = 2000;

interface Claimed {
  row: JobsTable;
  attempt: number;
}

interface Running {
  abort: AbortController;
  attempt: number;
}

export class JobWorker {
  private readonly db: Db;
  private readonly handlers: JobHandlers;
  private readonly clock: Clock;
  private readonly concurrency: number;
  private readonly pollMs: number;
  private readonly leaseMs: number;
  private readonly log: (message: string) => void;

  private loops: Promise<void>[] = [];
  private stopping = false;
  private sleepers = new Set<() => void>();
  private running = new Map<string, Running>();
  /** Jobs handed back to the queue at shutdown; their late results are dropped. */
  private released = new Set<string>();

  constructor(options: JobWorkerOptions) {
    this.db = options.db;
    this.handlers = options.handlers;
    this.clock = options.clock ?? { now: Date.now };
    this.concurrency =
      options.db.dialect === "sqlite" ? 1 : Math.max(1, Math.floor(options.concurrency ?? 1));
    this.pollMs = options.pollMs ?? 1000;
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.log = options.log ?? (() => {});
  }

  /** Starts claiming in the background. Does nothing without handlers. */
  start(): void {
    if (this.loops.length > 0 || this.stopping) return;
    if (Object.keys(this.handlers).length === 0) return;
    for (let i = 0; i < this.concurrency; i++) this.loops.push(this.loop());
  }

  /** Looks for jobs now rather than at the next poll (after enqueuing, say). */
  wake(): void {
    for (const resolve of this.sleepers) resolve();
    this.sleepers.clear();
  }

  /**
   * Runs ready jobs in the caller until none is left; returns how many ran.
   * For tests and one-off use; does not need `start`.
   */
  async drain(): Promise<number> {
    let ran = 0;
    while (!this.stopping) {
      const claimed = await this.claim();
      if (claimed === "again") continue;
      if (!claimed) break;
      await this.execute(claimed);
      ran += 1;
    }
    return ran;
  }

  /** Job ids whose handlers are running in this worker. */
  runningJobs(): string[] {
    return [...this.running.keys()];
  }

  /**
   * Stops claiming and waits up to `timeoutMs` for running handlers. Those
   * still running then are aborted and their jobs queued again.
   */
  async close(timeoutMs = 30_000): Promise<void> {
    this.stopping = true;
    this.wake();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.all(this.loops).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!timedOut) return;
    for (const [id, run] of this.running) {
      this.released.add(id);
      run.abort.abort(new Error("server shutting down"));
      try {
        await this.release(id, run.attempt);
      } catch (err) {
        this.log(`jobs: could not hand back ${id}: ${(err as Error).message}`);
      }
    }
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        const claimed = await this.claim();
        if (claimed === "again") continue;
        if (!claimed) {
          await this.sleep();
          continue;
        }
        await this.execute(claimed);
      } catch (err) {
        if (this.stopping) return;
        this.log(`jobs: ${(err as Error).message}`);
        await this.sleep();
      }
    }
  }

  private sleep(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.sleepers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.pollMs);
      this.sleepers.add(done);
    });
  }

  private maxAttempts(type: string): number {
    return this.handlers[type]?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** One ready job marked running, null when none is ready, "again" after a lost race. */
  private claim(): Promise<Claimed | null | "again"> {
    const types = Object.keys(this.handlers);
    if (types.length === 0) return Promise.resolve(null);
    return transaction(
      this.db,
      async (tx) => {
        const now = tx.now();
        let pick = tx.q
          .selectFrom("jobs")
          .selectAll()
          .where("type", "in", types)
          .where((eb) =>
            eb.or([
              eb.and([eb("state", "=", "queued"), eb("run_after", "<=", now)]),
              eb.and([eb("state", "=", "running"), eb("locked_until", "<=", now)]),
            ]),
          )
          .orderBy("run_after")
          .orderBy("id")
          .limit(1);
        if (this.db.dialect === "pg") pick = pick.forUpdate().skipLocked();
        const row = await pick.executeTakeFirst();
        if (!row) return null;
        if (row.state === "running" && row.attempts >= this.maxAttempts(row.type)) {
          await tx.q
            .updateTable("jobs")
            .set({
              state: "failed",
              locked_until: null,
              last_error: `lease expired during attempt ${row.attempts}; the worker running it stopped`,
              updated_at: now,
            })
            .where("id", "=", row.id)
            .where("state", "=", "running")
            .where("attempts", "=", row.attempts)
            .execute();
          this.log(`jobs: ${row.key} failed: its worker stopped during the last attempt`);
          return "again";
        }
        const attempt = row.attempts + 1;
        const claimed = await tx.q
          .updateTable("jobs")
          .set({
            state: "running",
            attempts: attempt,
            locked_until: now + this.leaseMs,
            updated_at: now,
          })
          .where("id", "=", row.id)
          .where("state", "=", row.state)
          .where("attempts", "=", row.attempts)
          .executeTakeFirst();
        if (Number(claimed.numUpdatedRows) === 0) return "again";
        return { row, attempt };
      },
      this.clock,
    );
  }

  private async execute({ row, attempt }: Claimed): Promise<void> {
    const handler = this.handlers[row.type];
    const abort = new AbortController();
    this.running.set(row.id, { abort, attempt });
    const renew = setInterval(
      () => {
        this.renew(row.id, attempt).catch((err) =>
          this.log(`jobs: could not renew the lease of ${row.key}: ${(err as Error).message}`),
        );
      },
      Math.max(1000, Math.floor(this.leaseMs / 3)),
    );
    renew.unref();
    let error: unknown = null;
    try {
      if (!handler) throw new Error(`no handler for job type ${row.type}`);
      await handler.run(JSON.parse(row.payload), {
        id: row.id,
        key: row.key,
        type: row.type,
        attempt,
        signal: abort.signal,
      });
    } catch (err) {
      error = err ?? new Error("job failed");
    } finally {
      clearInterval(renew);
      this.running.delete(row.id);
    }
    if (this.released.delete(row.id)) return;
    if (error === null) await this.finish(row, attempt);
    else await this.fail(row, attempt, error);
  }

  private fence(id: string, attempt: number) {
    return this.db.kysely
      .updateTable("jobs")
      .where("id", "=", id)
      .where("state", "=", "running")
      .where("attempts", "=", attempt);
  }

  private async renew(id: string, attempt: number): Promise<void> {
    const now = this.clock.now();
    await this.fence(id, attempt)
      .set({ locked_until: now + this.leaseMs, updated_at: now })
      .execute();
  }

  private async finish(row: JobsTable, attempt: number): Promise<void> {
    const res = await this.fence(row.id, attempt)
      .set({ state: "done", locked_until: null, last_error: null, updated_at: this.clock.now() })
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) === 0)
      this.log(`jobs: ${row.key} finished after its lease ran out; another worker has it`);
  }

  private async fail(row: JobsTable, attempt: number, error: unknown): Promise<void> {
    const now = this.clock.now();
    const message = (error instanceof Error ? error.message : String(error)).slice(
      0,
      MAX_ERROR_LENGTH,
    );
    const handler = this.handlers[row.type];
    const last = attempt >= this.maxAttempts(row.type);
    const backoff = (handler?.backoffMs ?? defaultBackoff)(attempt);
    await this.fence(row.id, attempt)
      .set(
        last
          ? { state: "failed", locked_until: null, last_error: message, updated_at: now }
          : {
              state: "queued",
              locked_until: null,
              last_error: message,
              run_after: now + Math.max(0, backoff),
              updated_at: now,
            },
      )
      .execute();
    this.log(
      last
        ? `jobs: ${row.key} failed after ${attempt} attempts: ${message}`
        : `jobs: ${row.key} attempt ${attempt} failed, retrying: ${message}`,
    );
  }

  /** Back to the queue, ready now, keeping the attempt it used. */
  private async release(id: string, attempt: number): Promise<void> {
    const now = this.clock.now();
    await this.fence(id, attempt)
      .set({ state: "queued", locked_until: null, run_after: now, updated_at: now })
      .execute();
  }
}
