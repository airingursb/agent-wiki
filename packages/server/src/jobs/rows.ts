/**
 * The worker's writes to the jobs table (§4.5). Every write about a running
 * job is fenced on (id, state = running, attempts = this attempt): once the
 * lease ran out and another worker took the job (bumping `attempts`), the old
 * holder's writes change nothing. Each returns whether it changed the row.
 */
import type { Db } from "../db/connect.js";
import type { JobsTable } from "../db/schema.js";
import { type Clock, transaction } from "../store/tx.js";

export interface Claimed {
  /** The row as the claim found it. */
  row: JobsTable;
  attempt: number;
}

export interface ClaimOptions {
  types: string[];
  leaseMs: number;
  maxAttempts: (type: string) => number;
  log: (message: string) => void;
}

/** One ready job marked running, null when none is ready, "again" after a lost race. */
export function claimJob(db: Db, clock: Clock, o: ClaimOptions): Promise<Claimed | null | "again"> {
  if (o.types.length === 0) return Promise.resolve(null);
  return transaction(
    db,
    async (tx) => {
      const now = tx.now();
      let pick = tx.q
        .selectFrom("jobs")
        .selectAll()
        .where("type", "in", o.types)
        .where((eb) =>
          eb.or([
            eb.and([eb("state", "=", "queued"), eb("run_after", "<=", now)]),
            eb.and([eb("state", "=", "running"), eb("locked_until", "<=", now)]),
          ]),
        )
        .orderBy("run_after")
        .orderBy("id")
        .limit(1);
      if (db.dialect === "pg") pick = pick.forUpdate().skipLocked();
      const row = await pick.executeTakeFirst();
      if (!row) return null;
      if (row.state === "running" && row.attempts >= o.maxAttempts(row.type)) {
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
        o.log(`jobs: ${row.key} failed: its worker stopped during the last attempt`);
        return "again";
      }
      const attempt = row.attempts + 1;
      const claimed = await tx.q
        .updateTable("jobs")
        .set({
          state: "running",
          attempts: attempt,
          locked_until: now + o.leaseMs,
          updated_at: now,
        })
        .where("id", "=", row.id)
        .where("state", "=", row.state)
        .where("attempts", "=", row.attempts)
        .executeTakeFirst();
      if (Number(claimed.numUpdatedRows) === 0) return "again";
      return { row, attempt };
    },
    clock,
  );
}

function fence(db: Db, id: string, attempt: number) {
  return db.kysely
    .updateTable("jobs")
    .where("id", "=", id)
    .where("state", "=", "running")
    .where("attempts", "=", attempt);
}

async function changed(q: Promise<{ numUpdatedRows: bigint }>): Promise<boolean> {
  return Number((await q).numUpdatedRows) > 0;
}

/** Pushes the lease forward. False when the lease is no longer this attempt's. */
export function renewLease(
  db: Db,
  id: string,
  attempt: number,
  now: number,
  leaseMs: number,
): Promise<boolean> {
  return changed(
    fence(db, id, attempt)
      .set({ locked_until: now + leaseMs, updated_at: now })
      .executeTakeFirst(),
  );
}

export function markDone(db: Db, id: string, attempt: number, now: number): Promise<boolean> {
  return changed(
    fence(db, id, attempt)
      .set({ state: "done", locked_until: null, last_error: null, updated_at: now })
      .executeTakeFirst(),
  );
}

/** Failed for good when `retryAt` is null, else queued again from then. */
export function markFailed(
  db: Db,
  id: string,
  attempt: number,
  now: number,
  message: string,
  retryAt: number | null,
): Promise<boolean> {
  return changed(
    fence(db, id, attempt)
      .set(
        retryAt === null
          ? { state: "failed", locked_until: null, last_error: message, updated_at: now }
          : {
              state: "queued",
              locked_until: null,
              last_error: message,
              run_after: retryAt,
              updated_at: now,
            },
      )
      .executeTakeFirst(),
  );
}

/** Back to the queue, ready now, keeping the attempt it used (shutdown). */
export function releaseJob(db: Db, id: string, attempt: number, now: number): Promise<boolean> {
  return changed(
    fence(db, id, attempt)
      .set({ state: "queued", locked_until: null, run_after: now, updated_at: now })
      .executeTakeFirst(),
  );
}

/**
 * Undoes a claim whose handler never started: the row goes back to how the
 * claim found it, attempt count included, but queued and ready.
 */
export function unclaimJob(db: Db, { row, attempt }: Claimed, now: number): Promise<boolean> {
  return changed(
    fence(db, row.id, attempt)
      .set({
        state: "queued",
        attempts: row.attempts,
        locked_until: null,
        run_after: row.state === "queued" ? row.run_after : now,
        updated_at: now,
      })
      .executeTakeFirst(),
  );
}
