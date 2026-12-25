/**
 * The hourly `cleanup` job (§4.5, §18.4): deletes what is past its retention.
 *
 * | Data | Deleted when |
 * | --- | --- |
 * | Soft-deleted pages | 30 days after `deleted_at` (rows only; blobs stay, see purge-pages.ts) |
 * | Idempotency keys | past `expires_at`, which is 7 days after the write (D4) |
 * | Handoffs | 90 days after they finished |
 * | Events | 90 days after `created_at` |
 * | Jobs | `done` 7 days, `failed` 30 days after their last update |
 *
 * Versions, renditions and blobs of live pages are kept forever.
 *
 * Each kind is deleted in batches of at most `batchSize` rows (pages: fewer,
 * since each takes its versions and comments along), one short transaction
 * per batch, so a run never holds locks for long. The abort signal is checked
 * before every batch: once it fires (timeout, lost lease, shutdown) nothing
 * more is deleted. Every batch re-checks its condition, so a run that is cut
 * short and retried, or runs twice, deletes the same rows and no others.
 *
 * Log lines carry counts only, never page ids or titles (hard rule 9).
 */
import type { Db } from "../db/connect.js";
import { PURGE_AFTER_MS } from "../http/pages.js";
import { type Clock, transaction } from "../store/tx.js";
import { purgePageBatch } from "./purge-pages.js";
import type { JobHandler } from "./worker.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const RETENTION = {
  /** Soft-deleted pages (§18.4). */
  deletedPagesMs: PURGE_AFTER_MS,
  /** Finished handoffs (§18.4). */
  handoffsMs: 90 * DAY_MS,
  /** The event outbox (§18.4). */
  eventsMs: 90 * DAY_MS,
  /** Jobs that ran to completion. */
  doneJobsMs: 7 * DAY_MS,
  /** Jobs that gave up, kept longer so operators can read `last_error`. */
  failedJobsMs: 30 * DAY_MS,
} as const;

export const CLEANUP_JOB = "cleanup";
export const DEFAULT_CLEANUP_BATCH = 500;
/** Pages per batch: each carries its versions, comments and index rows. */
export const DEFAULT_PURGE_BATCH = 20;

export interface CleanupOptions {
  db: Db;
  clock?: Clock;
  /** Stops the run before its next batch. */
  signal?: AbortSignal;
  /** Rows per batch. Default 500. */
  batchSize?: number;
  /** Pages per batch. Default 20. */
  purgeBatchSize?: number;
  log?: (message: string) => void;
  /** Called after each batch commits (tests use it to stop a run midway). */
  afterBatch?: (kind: CleanupKind, deleted: number) => void | Promise<void>;
}

export type CleanupKind = "idempotency_keys" | "handoffs" | "events" | "pages" | "jobs";

export interface CleanupResult {
  idempotency_keys: number;
  handoffs: number;
  events: number;
  pages: number;
  /** Versions and comments deleted with the purged pages. */
  versions: number;
  comments: number;
  jobs: number;
}

function stopIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("cleanup aborted");
}

const deleted = (r: { numDeletedRows: bigint }) => Number(r.numDeletedRows);

/** One pass over every kind. Throws if aborted; what was deleted before stays deleted. */
export async function runCleanup(o: CleanupOptions): Promise<CleanupResult> {
  const { db, signal } = o;
  const clock = o.clock ?? { now: Date.now };
  const limit = Math.max(1, Math.floor(o.batchSize ?? DEFAULT_CLEANUP_BATCH));
  const pageLimit = Math.max(1, Math.floor(o.purgeBatchSize ?? DEFAULT_PURGE_BATCH));
  const now = clock.now();
  const result: CleanupResult = {
    idempotency_keys: 0,
    handoffs: 0,
    events: 0,
    pages: 0,
    versions: 0,
    comments: 0,
    jobs: 0,
  };

  /** Runs `batch` until it deletes fewer than `size` rows. */
  const repeat = async (
    kind: CleanupKind,
    size: number,
    batch: () => Promise<number>,
  ): Promise<void> => {
    for (;;) {
      stopIfAborted(signal);
      const count = await batch();
      if (kind !== "pages") result[kind] += count;
      await o.afterBatch?.(kind, count);
      if (count < size) return;
    }
  };
  /** One batch in its own transaction; refuses to start once aborted. */
  const inTx = (fn: Parameters<typeof transaction<number>>[1]) =>
    transaction(
      db,
      (tx) => {
        stopIfAborted(signal);
        return fn(tx);
      },
      clock,
    );

  await repeat("idempotency_keys", limit, () =>
    inTx(async (tx) =>
      deleted(
        await tx.q
          .deleteFrom("idempotency_keys")
          .where((eb) =>
            eb(
              eb.refTuple("actor_id", "key"),
              "in",
              eb
                .selectFrom("idempotency_keys")
                .select(["actor_id", "key"])
                .where("expires_at", "<=", now)
                .limit(limit)
                .$asTuple("actor_id", "key"),
            ),
          )
          .executeTakeFirst(),
      ),
    ),
  );

  const handoffCutoff = now - RETENTION.handoffsMs;
  await repeat("handoffs", limit, () =>
    inTx(async (tx) => {
      // Finished: a stored final state, or still open on paper but expired
      // (core `effectiveState`) since before the cutoff.
      const ids = tx.q
        .selectFrom("handoffs")
        .select("id")
        .where((eb) =>
          eb.or([
            eb.and([
              eb("state", "in", ["done", "failed", "expired"]),
              eb("updated_at", "<=", handoffCutoff),
            ]),
            eb.and([
              eb("state", "in", ["pending", "claimed", "working"]),
              eb("expires_at", "<=", handoffCutoff),
              eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", handoffCutoff)]),
            ]),
          ]),
        )
        .limit(limit);
      return deleted(await tx.q.deleteFrom("handoffs").where("id", "in", ids).executeTakeFirst());
    }),
  );

  const eventCutoff = now - RETENTION.eventsMs;
  await repeat("events", limit, () =>
    inTx(async (tx) => {
      const seqs = tx.q
        .selectFrom("events")
        .select("seq")
        .where("created_at", "<=", eventCutoff)
        .orderBy("seq")
        .limit(limit);
      return deleted(await tx.q.deleteFrom("events").where("seq", "in", seqs).executeTakeFirst());
    }),
  );

  const pageCutoff = now - RETENTION.deletedPagesMs;
  await repeat("pages", pageLimit, async () => {
    const counts = await purgePageBatch(db, clock, pageCutoff, pageLimit, () =>
      stopIfAborted(signal),
    );
    result.pages += counts.pages;
    result.versions += counts.versions;
    result.comments += counts.comments;
    return counts.pages;
  });

  const doneCutoff = now - RETENTION.doneJobsMs;
  const failedCutoff = now - RETENTION.failedJobsMs;
  await repeat("jobs", limit, () =>
    inTx(async (tx) => {
      const ids = tx.q
        .selectFrom("jobs")
        .select("id")
        .where((eb) =>
          eb.or([
            eb.and([eb("state", "=", "done"), eb("updated_at", "<=", doneCutoff)]),
            eb.and([eb("state", "=", "failed"), eb("updated_at", "<=", failedCutoff)]),
          ]),
        )
        .limit(limit);
      return deleted(await tx.q.deleteFrom("jobs").where("id", "in", ids).executeTakeFirst());
    }),
  );

  if (result.events > 0) {
    // No webhook deliveries exist yet (§15.3); when they do, a delivery whose
    // cursor is behind the oldest kept event is dropped here and logged.
    o.log?.(`cleanup: dropped ${result.events} events older than 90 days`);
  }
  const total = Object.values(result).reduce((a, b) => a + b, 0);
  if (total > 0) {
    o.log?.(
      `cleanup: deleted ${result.pages} pages (${result.versions} versions, ${result.comments} comments), ` +
        `${result.idempotency_keys} idempotency keys, ${result.handoffs} handoffs, ` +
        `${result.events} events, ${result.jobs} jobs`,
    );
  }
  return result;
}

export interface CleanupHandlerOptions
  extends Omit<CleanupOptions, "signal" | "log" | "db" | "clock"> {}

/** The `cleanup` job handler. The payload is ignored; the key names the hour. */
export function cleanupHandler(
  db: Db,
  clock: Clock,
  log: (message: string) => void,
  options: CleanupHandlerOptions = {},
): JobHandler {
  return {
    // Retried at the next hour anyway; a few quick retries cover a busy database.
    maxAttempts: 3,
    async run(_payload, job) {
      await runCleanup({ ...options, db, clock, log, signal: job.signal });
    },
  };
}
