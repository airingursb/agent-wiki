/**
 * The hourly `cleanup` job (§4.5, §18.4): deletes what is past its retention.
 *
 * | Data | Deleted when |
 * | --- | --- |
 * | Idempotency keys | past `expires_at`, which is 7 days after the write (D4) |
 * | Handoffs | 90 days after they finished |
 * | Events | 90 days after `created_at` |
 * | Sessions | past `expires_at` |
 * | Jobs | `done` 7 days, `failed` 30 days after their last update |
 * | App file uploads | 7 days after they were sent (the row; the blob stays) |
 * | Soft-deleted pages | 30 days after `deleted_at` (rows only; blobs stay, see purge-pages.ts) |
 *
 * Versions, renditions and blobs of live pages are kept forever.
 *
 * Kinds run in that order; pages come last, so a page that keeps failing can
 * never hold the other kinds back (and it is skipped, see purge-pages.ts).
 *
 * Each kind is deleted in batches of at most `batchSize` rows (pages: fewer,
 * since each takes its versions and comments along), one short transaction
 * per batch, so a run never holds locks for long. The abort signal (timeout,
 * lost lease, shutdown) is checked before every batch and again at the end of
 * every batch's transaction: an abort that fires during a batch rolls that
 * batch back. Every batch re-checks its condition, so a run that is cut short
 * and retried, or runs twice, deletes the same rows and no others.
 *
 * Log lines carry counts only, never page ids or titles (hard rule 9).
 */
import type { ExpressionBuilder } from "kysely";
import type { Db } from "../db/connect.js";
import type { Database } from "../db/schema.js";
import { PURGE_AFTER_MS } from "../http/pages.js";
import type { Ctx } from "../store/context.js";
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
  /** Files uploaded ahead of a publish (D45). */
  blobUploadsMs: 7 * DAY_MS,
} as const;

export const CLEANUP_JOB = "cleanup";
export const DEFAULT_CLEANUP_BATCH = 500;
/** Pages per batch: each carries its versions, comments and index rows. */
export const DEFAULT_PURGE_BATCH = 20;

export type CleanupKind =
  "idempotency_keys" | "handoffs" | "events" | "sessions" | "jobs" | "blob_uploads" | "pages";

export interface CleanupOptions {
  db: Db;
  clock?: Clock;
  /** Stops the run; a batch in flight rolls back. */
  signal?: AbortSignal;
  /** Rows per batch. Default 500. */
  batchSize?: number;
  /** Pages per batch. Default 20. */
  purgeBatchSize?: number;
  log?: (message: string) => void;
  /** Called after each batch commits (tests use it to stop a run midway). */
  afterBatch?: (kind: CleanupKind, deleted: number) => void | Promise<void>;
  /**
   * Called inside each batch's transaction before it commits (tests): after
   * its deletes, and for pages also after the pick, before the deletes.
   */
  duringBatch?: (kind: CleanupKind, stage: "picked" | "deleted") => void | Promise<void>;
}

export interface CleanupResult {
  idempotency_keys: number;
  handoffs: number;
  events: number;
  sessions: number;
  jobs: number;
  blob_uploads: number;
  pages: number;
  /** Versions and comments deleted with the purged pages. */
  versions: number;
  comments: number;
  /** Pages that could not be purged this run and were skipped. */
  pages_failed: number;
}

function stopIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("cleanup aborted");
}

const deleted = (r: { numDeletedRows: bigint }) => Number(r.numDeletedRows);

type HandoffEb = ExpressionBuilder<Database, "handoffs">;

/**
 * A handoff finished at or before `cutoff`: done or failed (their last
 * update), expired (when it expired; `updated_at` moves when it is marked
 * expired), or still open on paper but past its expiry and lease (core
 * `effectiveState`).
 */
function handoffFinishedBy(cutoff: number) {
  return (eb: HandoffEb) =>
    eb.or([
      eb.and([eb("state", "in", ["done", "failed"]), eb("updated_at", "<=", cutoff)]),
      eb.and([eb("state", "=", "expired"), eb("expires_at", "<=", cutoff)]),
      eb.and([
        eb("state", "in", ["pending", "claimed", "working"]),
        eb("expires_at", "<=", cutoff),
        eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", cutoff)]),
      ]),
    ]);
}

type JobEb = ExpressionBuilder<Database, "jobs">;

function jobFinishedBy(doneCutoff: number, failedCutoff: number) {
  return (eb: JobEb) =>
    eb.or([
      eb.and([eb("state", "=", "done"), eb("updated_at", "<=", doneCutoff)]),
      eb.and([eb("state", "=", "failed"), eb("updated_at", "<=", failedCutoff)]),
    ]);
}

/** One pass over every kind. Throws if aborted; batches committed before stay deleted. */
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
    sessions: 0,
    jobs: 0,
    blob_uploads: 0,
    pages: 0,
    versions: 0,
    comments: 0,
    pages_failed: 0,
  };

  /** Runs `batch` until it looks at fewer than `size` rows. */
  const repeat = async (
    kind: CleanupKind,
    size: number,
    batch: () => Promise<{ seen: number; deleted: number }>,
  ): Promise<void> => {
    for (;;) {
      stopIfAborted(signal);
      const r = await batch();
      await o.afterBatch?.(kind, r.deleted);
      if (r.seen < size) return;
    }
  };
  /** A batch of one table in its own transaction; an abort at its start or end rolls it back. */
  const rows = (kind: Exclude<CleanupKind, "pages">, fn: (tx: Ctx) => Promise<number>) =>
    repeat(kind, limit, async () => {
      const n = await transaction(
        db,
        async (tx) => {
          stopIfAborted(signal);
          const n = await fn(tx);
          await o.duringBatch?.(kind, "deleted");
          stopIfAborted(signal);
          return n;
        },
        clock,
      );
      result[kind] += n;
      return { seen: n, deleted: n };
    });

  await rows("idempotency_keys", async (tx) =>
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
  );

  // The outer DELETE repeats the condition: on Postgres a row changed by a
  // concurrent commit after the subquery read it is re-checked against it.
  const handoffDone = handoffFinishedBy(now - RETENTION.handoffsMs);
  await rows("handoffs", async (tx) => {
    const ids = tx.q.selectFrom("handoffs").select("id").where(handoffDone).limit(limit);
    return deleted(
      await tx.q
        .deleteFrom("handoffs")
        .where("id", "in", ids)
        .where(handoffDone)
        .executeTakeFirst(),
    );
  });

  // `events.created_at` has no index, but `seq` (the primary key) grows with
  // it: look only at the oldest `limit` events by seq and keep those past
  // their 90 days. An hour with nothing to drop reads `limit` rows, not the
  // table. An old event behind a newer one (clock skew between instances)
  // waits until the newer one goes.
  const eventCutoff = now - RETENTION.eventsMs;
  await rows("events", async (tx) => {
    const seqs = tx.q
      .selectFrom(
        tx.q
          .selectFrom("events")
          .select(["seq", "created_at"])
          .orderBy("seq")
          .limit(limit)
          .as("oldest"),
      )
      .select("oldest.seq")
      .where("oldest.created_at", "<=", eventCutoff);
    return deleted(await tx.q.deleteFrom("events").where("seq", "in", seqs).executeTakeFirst());
  });
  if (result.events > 0) {
    // No webhook deliveries exist yet (§15.3); when they do, a delivery whose
    // cursor is behind the oldest kept event is dropped here and logged.
    o.log?.(`cleanup: dropped ${result.events} events older than 90 days`);
  }

  // Session lookups already refuse these (`expires_at > now`); this only frees the rows.
  await rows("sessions", async (tx) => {
    const ids = tx.q
      .selectFrom("sessions")
      .select("id")
      .where("expires_at", "<=", now)
      .limit(limit);
    return deleted(
      await tx.q
        .deleteFrom("sessions")
        .where("id", "in", ids)
        .where("expires_at", "<=", now)
        .executeTakeFirst(),
    );
  });

  const jobDone = jobFinishedBy(now - RETENTION.doneJobsMs, now - RETENTION.failedJobsMs);
  await rows("jobs", async (tx) => {
    const ids = tx.q.selectFrom("jobs").select("id").where(jobDone).limit(limit);
    return deleted(await tx.q.deleteFrom("jobs").where("id", "in", ids).executeTakeFirst());
  });

  await rows("blob_uploads", async (tx) =>
    deleted(
      await tx.q
        .deleteFrom("blob_uploads")
        .where((eb) =>
          eb(
            eb.refTuple("user_id", "sha256"),
            "in",
            eb
              .selectFrom("blob_uploads")
              .select(["user_id", "sha256"])
              .where("created_at", "<=", now - RETENTION.blobUploadsMs)
              .limit(limit)
              .$asTuple("user_id", "sha256"),
          ),
        )
        // Again: one that was just uploaded a second time stays.
        .where("created_at", "<=", now - RETENTION.blobUploadsMs)
        .executeTakeFirst(),
    ),
  );

  // Pages last. A page that fails alone is skipped for the rest of the run.
  const skip = new Set<string>();
  const errors = new Set<string>();
  const pageCutoff = now - RETENTION.deletedPagesMs;
  try {
    await repeat("pages", pageLimit, async () => {
      const r = await purgePageBatch({
        db,
        clock,
        cutoff: pageCutoff,
        limit: pageLimit,
        skip,
        checkAbort: () => stopIfAborted(signal),
        duringBatch: async (stage) => {
          await o.duringBatch?.("pages", stage);
        },
      });
      result.pages += r.pages;
      result.versions += r.versions;
      result.comments += r.comments;
      for (const id of r.failed) skip.add(id);
      for (const e of r.errors) errors.add(e);
      return { seen: r.picked, deleted: r.pages };
    });
  } finally {
    result.pages_failed = skip.size;
    if (skip.size > 0) {
      o.log?.(
        `cleanup: could not purge ${skip.size} pages (${[...errors].sort().join(", ")}); skipped them this run`,
      );
    }
  }

  const { pages_failed: _, ...counts } = result;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total > 0) {
    o.log?.(
      `cleanup: deleted ${result.pages} pages (${result.versions} versions, ${result.comments} comments), ` +
        `${result.idempotency_keys} idempotency keys, ${result.handoffs} handoffs, ` +
        `${result.events} events, ${result.sessions} sessions, ${result.jobs} jobs, ${result.blob_uploads} uploads`,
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
