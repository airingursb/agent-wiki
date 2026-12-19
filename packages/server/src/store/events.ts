import { newId } from "@awiki/core";
import { sql } from "kysely";
import type { EventsTable } from "../db/schema.js";
import { type Ctx, json } from "./context.js";

/**
 * Appends an event to the outbox, in the caller's write transaction (§15.1).
 *
 * Readers page through events by `seq`. On Postgres, a sequence value is taken
 * at insert time but becomes visible at commit, so two transactions could
 * commit out of order and a reader could skip the earlier one. The
 * transaction-scoped advisory lock (released at commit) makes event-writing
 * transactions commit in seq order (migrations/0002_events.pg.sql). SQLite
 * has one writer at a time, so it needs nothing.
 */
export async function appendEvent(
  ctx: Ctx,
  input: { type: string; pageId?: string | null; actorId?: string | null; payload: unknown },
): Promise<Omit<EventsTable, "seq">> {
  if (ctx.dialect === "pg") {
    await sql`SELECT pg_advisory_xact_lock(hashtext('awiki.events'))`.execute(ctx.q);
  }
  const row = {
    id: newId("event"),
    type: input.type,
    page_id: input.pageId ?? null,
    actor_id: input.actorId ?? null,
    payload: json.stringify(input.payload),
    created_at: ctx.now(),
  };
  await ctx.q.insertInto("events").values(row).execute();
  return row;
}

/** Events after `seq`, oldest first. */
export function eventsAfter(ctx: Ctx, seq: number, limit: number) {
  return ctx.q
    .selectFrom("events")
    .selectAll()
    .where("seq", ">", seq)
    .orderBy("seq")
    .limit(limit)
    .execute();
}
