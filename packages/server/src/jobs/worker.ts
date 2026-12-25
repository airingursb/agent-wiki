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
 * cannot loop forever. Leases compare `locked_until` with each instance's own
 * clock, so instances need roughly synchronised clocks; the default 5-minute
 * lease tolerates skew of seconds. Every write about a running job is fenced
 * on (id, state = running, attempts): a worker whose lease ran out and was
 * taken over changes nothing. When a renewal finds the lease gone, the
 * handler's `signal` is aborted and its result is dropped.
 *
 * Failures: a handler that throws, or runs past its `timeoutMs`, is retried
 * after an exponential backoff until `maxAttempts`; then the job is `failed`,
 * with the last error and the number of attempts kept on the row. A timed-out
 * handler is aborted (`signal`) and left behind: the worker moves on.
 *
 * Shutdown: `close` stops claiming and waits for running handlers. Past the
 * timeout it aborts them (`signal`) and puts their jobs back in the queue, so
 * no job is lost; jobs are idempotent (§4.5), so running one again is safe.
 *
 * Privacy (hard rule 9): `last_error` and the log are readable by operators
 * who may not be able to read every page. Handlers must not put page titles,
 * page ids or page text in thrown errors or log lines; the job key is the
 * only reference to the work that leaves the handler.
 */
import type { Db } from "../db/connect.js";
import type { JobsTable } from "../db/schema.js";
import type { Clock } from "../store/tx.js";
import {
  type Claimed,
  claimJob,
  markDone,
  markFailed,
  releaseJob,
  renewLease,
  unclaimJob,
} from "./rows.js";

export interface JobRun {
  id: string;
  key: string;
  type: string;
  /** 1 on the first run. */
  attempt: number;
  /**
   * Aborted when the job must stop: the server shuts down, the handler ran
   * past `timeoutMs`, or the lease was lost to another worker. Whatever the
   * handler does after that is not recorded.
   */
  signal: AbortSignal;
}

export interface JobHandler {
  /**
   * Does the work. Errors thrown here end up in `jobs.last_error` and the
   * server log: never put page titles, ids or text in them (hard rule 9).
   */
  run(payload: unknown, job: JobRun): Promise<void>;
  /** Runs before the job is marked failed. Default 5. */
  maxAttempts?: number;
  /** Wait before attempt `attempt + 1`, after attempt `attempt` failed. Default: `defaultBackoff`. */
  backoffMs?: (attempt: number) => number;
  /** How long one attempt may run before it is aborted and counted as failed. Default 10 min. */
  timeoutMs?: number;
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
  /**
   * How long a claim holds before another worker may take the job. Renewed
   * every third of it while running. Default 5 min; at least `MIN_LEASE_MS`.
   */
  leaseMs?: number;
  log?: (message: string) => void;
}

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_LEASE_MS = 5 * 60_000;
/** Renewals run at most this often. */
const MIN_RENEW_MS = 1000;
/** Shortest lease: three renewals fit in it. */
export const MIN_LEASE_MS = 3 * MIN_RENEW_MS;

/** 10 s, 20 s, 40 s, … capped at one hour. */
export function defaultBackoff(attempt: number): number {
  return Math.min(10_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
}

const MAX_ERROR_LENGTH = 2000;

/** How an attempt ended. Only `ok` and `error` are written to the row by `execute`. */
type Outcome =
  | { kind: "ok" }
  | { kind: "error"; error: unknown }
  /** Shutdown handed the job back; `close` wrote the row. */
  | { kind: "released" }
  /** Another worker holds the job now; nothing to write. */
  | { kind: "lost" };

interface Running {
  id: string;
  attempt: number;
  abort: AbortController;
  /** Stops waiting for the handler: aborts it and ends the attempt with `outcome`. */
  abandon(reason: Error, outcome: Outcome): void;
}

/** One running attempt: a job can be claimed again by this same worker once its lease ran out. */
const runKey = (id: string, attempt: number) => `${id}#${attempt}`;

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
  /** By `runKey`. */
  private running = new Map<string, Running>();

  constructor(options: JobWorkerOptions) {
    this.db = options.db;
    this.handlers = options.handlers;
    this.clock = options.clock ?? { now: Date.now };
    this.concurrency =
      options.db.dialect === "sqlite" ? 1 : Math.max(1, Math.floor(options.concurrency ?? 1));
    this.pollMs = options.pollMs ?? 1000;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    if (!(this.leaseMs >= MIN_LEASE_MS))
      throw new Error(`leaseMs must be at least ${MIN_LEASE_MS} ms (three renewals)`);
    for (const [type, h] of Object.entries(this.handlers)) {
      if (h.timeoutMs !== undefined && !(h.timeoutMs > 0))
        throw new Error(`timeoutMs of job type ${type} must be positive`);
    }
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
      if (!(await this.runClaimed(claimed))) break;
      ran += 1;
    }
    return ran;
  }

  /** Job ids whose handlers are running in this worker. */
  runningJobs(): string[] {
    return [...new Set([...this.running.values()].map((r) => r.id))];
  }

  /**
   * Stops claiming and waits up to `timeoutMs` for running handlers. Those
   * still running then are aborted and their jobs queued again. Resolves once
   * the worker has stopped touching the database.
   */
  async close(timeoutMs = 30_000): Promise<void> {
    this.stopping = true;
    this.wake();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const all = Promise.all(this.loops);
    const timedOut = await Promise.race([
      all.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!timedOut) return;
    for (const run of [...this.running.values()]) {
      run.abandon(new Error("server shutting down"), { kind: "released" });
      try {
        await releaseJob(this.db, run.id, run.attempt, this.clock.now());
      } catch (err) {
        this.log(`jobs: could not hand back ${run.id}: ${(err as Error).message}`);
      }
    }
    // The loops end now: every attempt was abandoned, so none waits for its handler.
    await all;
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
        await this.runClaimed(claimed);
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

  /**
   * Runs a claimed job, unless `close` began while the claim was in flight:
   * then the claim is undone and the handler never starts. False in that case.
   */
  private async runClaimed(claimed: Claimed): Promise<boolean> {
    if (this.stopping) {
      await unclaimJob(this.db, claimed, this.clock.now());
      return false;
    }
    await this.execute(claimed);
    return true;
  }

  /** One ready job marked running, null when none is ready, "again" after a lost race. */
  private claim(): Promise<Claimed | null | "again"> {
    return claimJob(this.db, this.clock, {
      types: Object.keys(this.handlers),
      leaseMs: this.leaseMs,
      maxAttempts: (type) => this.maxAttempts(type),
      log: this.log,
    });
  }

  private async execute({ row, attempt }: Claimed): Promise<void> {
    const handler = this.handlers[row.type];
    const key = runKey(row.id, attempt);
    const abort = new AbortController();
    let settle!: (outcome: Outcome) => void;
    const abandoned = new Promise<Outcome>((resolve) => {
      settle = resolve;
    });
    const run: Running = {
      id: row.id,
      attempt,
      abort,
      abandon(reason, outcome) {
        // Settle first: a handler that returns as soon as it is aborted must not win the race.
        settle(outcome);
        abort.abort(reason);
      },
    };
    this.running.set(key, run);

    const renew = setInterval(
      () => {
        renewLease(this.db, row.id, attempt, this.clock.now(), this.leaseMs).then(
          (held) => {
            // Not held because the attempt just ended, or was already stopped: nothing to do.
            if (held || abort.signal.aborted || this.running.get(key) !== run) return;
            this.log(`jobs: ${row.key} lost its lease to another worker; stopping it`);
            run.abandon(new Error("lease lost"), { kind: "lost" });
          },
          (err) =>
            this.log(`jobs: could not renew the lease of ${row.key}: ${(err as Error).message}`),
        );
      },
      Math.max(MIN_RENEW_MS, Math.floor(this.leaseMs / 3)),
    );
    renew.unref();
    const timeoutMs = handler?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = setTimeout(() => {
      const error = new Error(`timed out after ${timeoutMs} ms`);
      run.abandon(error, { kind: "error", error });
    }, timeoutMs);
    deadline.unref();

    const work = (async (): Promise<Outcome> => {
      if (!handler) throw new Error(`no handler for job type ${row.type}`);
      await handler.run(JSON.parse(row.payload), {
        id: row.id,
        key: row.key,
        type: row.type,
        attempt,
        signal: abort.signal,
      });
      return { kind: "ok" };
    })().catch((err): Outcome => ({ kind: "error", error: err ?? new Error("job failed") }));

    let outcome: Outcome;
    try {
      outcome = await Promise.race([work, abandoned]);
    } finally {
      clearInterval(renew);
      clearTimeout(deadline);
      this.running.delete(key);
    }
    if (outcome.kind === "ok") await this.finish(row, attempt);
    else if (outcome.kind === "error") await this.fail(row, attempt, outcome.error);
  }

  private async finish(row: JobsTable, attempt: number): Promise<void> {
    if (!(await markDone(this.db, row.id, attempt, this.clock.now())))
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
    const retryAt = last ? null : now + Math.max(0, backoff);
    if (!(await markFailed(this.db, row.id, attempt, now, message, retryAt))) {
      this.log(`jobs: ${row.key} failed after its lease ran out; another worker has it`);
      return;
    }
    this.log(
      last
        ? `jobs: ${row.key} failed after ${attempt} attempts: ${message}`
        : `jobs: ${row.key} attempt ${attempt} failed, retrying: ${message}`,
    );
  }
}
