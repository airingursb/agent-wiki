/**
 * The jobs table as a queue (§4.5). Scheduling is keyed: a job's `key` is
 * unique (`render:v_…`), so scheduling the same work twice leaves one row.
 * `enqueueJob` takes a Ctx, so a write can schedule its follow-up work in the
 * same transaction: the job exists exactly when the write committed.
 *
 * In the store, not `jobs/`, so that store writes can schedule work without
 * depending on the worker; `jobs/queue.ts` re-exports it.
 */
import { newId } from "@awiki/core";
import type { JobsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

export type JobState = JobsTable["state"];

export interface EnqueueJob {
  type: string;
  /** Identifies the work, e.g. `render:v_…`. Enqueuing a key that exists is a no-op. */
  key: string;
  /** Serialised as JSON. */
  payload?: unknown;
  /** Not before this time (ms since epoch). Default: now. */
  runAfter?: number;
}

export interface Enqueued {
  /** The job's id: the new row, or the one that already had this key. */
  id: string;
  /** False when a job with this key already existed (in any state). */
  created: boolean;
  state: JobState;
}

/**
 * Schedules a job unless one with the same key exists. An existing job is
 * left as it is, whatever its state: `done` work is not redone and a `failed`
 * job is not revived by scheduling it again (open question on #152).
 */
export async function enqueueJob(ctx: Ctx, job: EnqueueJob): Promise<Enqueued> {
  if (!job.type) throw new Error("job type is required");
  if (!job.key) throw new Error("job key is required");
  const now = ctx.now();
  const id = newId("job");
  await ctx.q
    .insertInto("jobs")
    .values({
      id,
      key: job.key,
      type: job.type,
      payload: JSON.stringify(job.payload ?? null),
      state: "queued",
      attempts: 0,
      run_after: job.runAfter ?? now,
      locked_until: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  const row = await getJobByKey(ctx, job.key);
  if (!row) throw new Error(`job ${job.key} vanished after a key conflict`);
  return { id: row.id, created: row.id === id, state: row.state };
}

export function getJob(ctx: Ctx, id: string): Promise<JobsTable | undefined> {
  return ctx.q.selectFrom("jobs").selectAll().where("id", "=", id).executeTakeFirst();
}

export function getJobByKey(ctx: Ctx, key: string): Promise<JobsTable | undefined> {
  return ctx.q.selectFrom("jobs").selectAll().where("key", "=", key).executeTakeFirst();
}

export interface JobCount {
  type: string;
  state: Exclude<JobState, "done">;
  count: number;
}

/**
 * Jobs waiting, running and failed, by type: the queue depth for `/metrics`
 * (§18.6). Finished jobs are left out; they only grow.
 */
export async function jobCounts(ctx: Ctx): Promise<JobCount[]> {
  const rows = await ctx.q
    .selectFrom("jobs")
    .select(["type", "state", (eb) => eb.fn.countAll<number | string>().as("count")])
    .where("state", "in", ["queued", "running", "failed"])
    .groupBy(["type", "state"])
    .orderBy("type")
    .orderBy("state")
    .execute();
  return rows.map((r) => ({
    type: r.type,
    state: r.state as JobCount["state"],
    count: Number(r.count),
  }));
}

/** Puts a job that failed more than `afterMs` ago back in the queue, for work someone asks for again. */
export async function retryFailedJob(ctx: Ctx, key: string, afterMs: number): Promise<void> {
  const now = ctx.now();
  await ctx.q
    .updateTable("jobs")
    .set({ state: "queued", attempts: 0, run_after: now, last_error: null, updated_at: now })
    .where("key", "=", key)
    .where("state", "=", "failed")
    .where("updated_at", "<=", now - afterMs)
    .execute();
}
