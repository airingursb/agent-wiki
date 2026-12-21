/**
 * Handoffs (§11.5, D21). Rows record what last happened; the state people see
 * is `effectiveState` (core/handoffs.ts), computed at read time, and the SQL
 * here uses the same rule (`stateIs`) so lists filter by effective state
 * before pagination. Writes are conditional updates, so two watchers racing
 * for one handoff can't both win, on either engine.
 */
import {
  type Actor,
  effectiveState,
  HANDOFF_TIMING,
  type HandoffState,
  newId,
  OPEN_HANDOFF_STATES,
  type PermissionTables,
  readableWhere,
} from "@awiki/core";
import type { Expression, ExpressionBuilder, Kysely, SqlBool } from "kysely";
import type { Database, HandoffsTable } from "../db/schema.js";
import { type Ctx, isUniqueViolation } from "./context.js";

type Eb = ExpressionBuilder<Database, "handoffs">;

export function stateOf(row: HandoffsTable, now: number): HandoffState {
  return effectiveState(
    {
      state: row.state,
      leaseUntil: row.lease_until,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    },
    now,
  );
}

/** SQL for "the effective state is `state` at `now`" (same rule as `effectiveState`). */
function stateIs(eb: Eb, state: HandoffState, now: number): Expression<SqlBool> {
  const held = eb.and([
    eb("handoffs.state", "in", ["claimed", "working"]),
    eb("handoffs.lease_until", "is not", null),
    eb("handoffs.lease_until", ">", now),
  ]);
  const unheld = eb.or([
    eb("handoffs.state", "=", "pending"),
    eb.and([
      eb("handoffs.state", "in", ["claimed", "working"]),
      eb.or([eb("handoffs.lease_until", "is", null), eb("handoffs.lease_until", "<=", now)]),
    ]),
  ]);
  switch (state) {
    case "pending":
      return eb.and([unheld, eb("handoffs.expires_at", ">", now)]);
    case "expired":
      return eb.or([
        eb("handoffs.state", "=", "expired"),
        eb.and([unheld, eb("handoffs.expires_at", "<=", now)]),
      ]);
    case "claimed":
    case "working":
      return eb.and([held, eb("handoffs.state", "=", state)]);
    default:
      return eb("handoffs.state", "=", state);
  }
}

export function getHandoff(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("handoffs").selectAll().where("id", "=", id).executeTakeFirst();
}

/** The thread's stored-open handoff (pending, claimed or working), if any. */
function storedOpen(ctx: Ctx, threadId: string) {
  return ctx.q
    .selectFrom("handoffs")
    .selectAll()
    .where("thread_id", "=", threadId)
    .where("state", "in", [...OPEN_HANDOFF_STATES])
    .executeTakeFirst();
}

export type CreateResult = { ok: HandoffsTable } | { open: HandoffsTable };

/**
 * A new pending handoff, unless the thread already has an unfinished one
 * (`{ open }`). A stored-open row that has expired is marked `expired` first,
 * so the one-open-per-thread index lets the new row in.
 */
export async function createHandoff(
  ctx: Ctx,
  o: {
    pageId: string;
    threadId: string;
    requestedBy: string;
    targetUserId: string;
    targetSession: string | null;
    note: string | null;
  },
): Promise<CreateResult> {
  const now = ctx.now();
  const existing = await storedOpen(ctx, o.threadId);
  if (existing) {
    if (stateOf(existing, now) !== "expired") return { open: existing };
    await ctx.q
      .updateTable("handoffs")
      .set({ state: "expired", lease_until: null, updated_at: now })
      .where("id", "=", existing.id)
      .execute();
  }
  const row: HandoffsTable = {
    id: newId("handoff"),
    page_id: o.pageId,
    thread_id: o.threadId,
    requested_by: o.requestedBy,
    target_user_id: o.targetUserId,
    target_session: o.targetSession,
    state: "pending",
    note: o.note,
    agent_note: null,
    claimed_by_token: null,
    claimed_session: null,
    lease_until: null,
    result_version_id: null,
    created_at: now,
    updated_at: now,
    expires_at: now + HANDOFF_TIMING.pendingMs,
  };
  try {
    await ctx.q.insertInto("handoffs").values(row).execute();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const winner = await storedOpen(ctx, o.threadId);
    if (winner) return { open: winner };
    throw err;
  }
  return { ok: row };
}

/**
 * Claims the handoff if it is effectively pending at `now`; false when someone
 * else got there first (or it expired). One conditional UPDATE, so exactly one
 * of several racing claims succeeds.
 */
export async function claimHandoff(
  ctx: Ctx,
  id: string,
  o: { tokenId: string | null; session: string | null },
): Promise<HandoffsTable | null> {
  const now = ctx.now();
  const r = await ctx.q
    .updateTable("handoffs")
    .set({
      state: "claimed",
      claimed_by_token: o.tokenId,
      claimed_session: o.session,
      lease_until: now + HANDOFF_TIMING.leaseMs,
      updated_at: now,
    })
    .where("id", "=", id)
    .where((eb) => stateIs(eb, "pending", now))
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) !== 1) return null;
  return (await getHandoff(ctx, id)) ?? null;
}

/**
 * Moves a held handoff on (working, done, failed) if `row` is still how it is
 * stored and its claim hasn't lapsed; null when it changed underneath.
 */
export async function advanceHandoff(
  ctx: Ctx,
  row: HandoffsTable,
  next: {
    state: "working" | "done" | "failed";
    agentNote?: string | null;
    resultVersionId?: string | null;
  },
): Promise<HandoffsTable | null> {
  const now = ctx.now();
  const held = next.state === "working";
  const r = await ctx.q
    .updateTable("handoffs")
    .set({
      state: next.state,
      lease_until: held ? now + HANDOFF_TIMING.leaseMs : null,
      updated_at: now,
      ...(next.agentNote !== undefined ? { agent_note: next.agentNote } : {}),
      ...(next.resultVersionId !== undefined ? { result_version_id: next.resultVersionId } : {}),
    })
    .where("id", "=", row.id)
    .where("state", "=", row.state)
    .where("updated_at", "=", row.updated_at)
    .where("lease_until", ">", now)
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) !== 1) return null;
  return (await getHandoff(ctx, row.id)) ?? null;
}

export type StateFilter = HandoffState | "open" | "all";

/**
 * Handoffs where `userId` is the target (or the requester), on pages `actor`
 * can read, newest first, `limit + 1` rows so the caller can tell whether
 * there is a next page (hard rule 6: filtered before pagination).
 */
export function listHandoffs(
  ctx: Ctx,
  actor: Actor,
  o: {
    userId: string;
    role: "target" | "requested";
    state: StateFilter;
    pageId?: string;
    before?: { createdAt: number; id: string };
    limit: number;
  },
) {
  const now = ctx.now();
  const readable = (ctx.q as unknown as Kysely<PermissionTables>)
    .selectFrom("pages")
    .select("pages.id")
    .where((eb) => readableWhere(eb, actor));
  let q = ctx.q
    .selectFrom("handoffs")
    .selectAll()
    .where(o.role === "target" ? "target_user_id" : "requested_by", "=", o.userId)
    .where("page_id", "in", readable as never);
  if (o.pageId) q = q.where("page_id", "=", o.pageId);
  const state = o.state;
  if (state === "open") {
    q = q.where((eb) =>
      eb.or(OPEN_HANDOFF_STATES.map((s) => stateIs(eb as unknown as Eb, s, now))),
    );
  } else if (state !== "all") {
    q = q.where((eb) => stateIs(eb as unknown as Eb, state, now));
  }
  if (o.before) {
    const b = o.before;
    q = q.where((eb) =>
      eb.or([
        eb("created_at", "<", b.createdAt),
        eb.and([eb("created_at", "=", b.createdAt), eb("id", "<", b.id)]),
      ]),
    );
  }
  return q
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(o.limit + 1)
    .execute();
}

/**
 * Handoffs `userId` might claim now, oldest first: effectively pending, and
 * not reserved for another session (D21). The caller still checks page access.
 */
export function claimCandidates(
  ctx: Ctx,
  o: { userId: string; session: string | null; pageId?: string; limit: number },
) {
  const now = ctx.now();
  let q = ctx.q
    .selectFrom("handoffs")
    .selectAll()
    .where("target_user_id", "=", o.userId)
    .where((eb) => stateIs(eb, "pending", now))
    .where((eb) =>
      eb.or([
        eb("target_session", "is", null),
        eb("created_at", "<=", now - HANDOFF_TIMING.firstClaimMs),
        ...(o.session !== null ? [eb("target_session", "=", o.session)] : []),
      ]),
    );
  if (o.pageId) q = q.where("page_id", "=", o.pageId);
  return q.orderBy("created_at").orderBy("id").limit(o.limit).execute();
}

/** The latest handoff of each thread. */
export async function latestHandoffs(
  ctx: Ctx,
  threadIds: string[],
): Promise<Map<string, HandoffsTable>> {
  const out = new Map<string, HandoffsTable>();
  if (threadIds.length === 0) return out;
  const rows = await ctx.q
    .selectFrom("handoffs")
    .selectAll()
    .where("thread_id", "in", threadIds)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  for (const r of rows) out.set(r.thread_id, r);
  return out;
}
