import type { CommentsTable, HandoffsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";
import { appendEvent } from "./events.js";

/**
 * Outbox events for comments, threads, reactions and handoffs (§15.1, D37), written in
 * the same transaction as the change. Payloads carry ids only: never the body.
 */

/** `@handle` in a comment body; a handle is a space name (core NAME_PATTERN). */
const MENTION = /(?<![\w@./-])@([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)(?![\w-])/g;

/** The users a body names with `@handle`, as ids; unknown handles are ignored. */
export async function mentionedUsers(ctx: Ctx, body: string): Promise<string[]> {
  const handles = [...new Set([...body.matchAll(MENTION)].map((m) => m[1] as string))];
  if (handles.length === 0) return [];
  const rows = await ctx.q
    .selectFrom("users")
    .select(["id", "handle"])
    .where("handle", "in", handles.slice(0, 50))
    .execute();
  // Keep the order people were named in.
  const byHandle = new Map(rows.map((r) => [r.handle, r.id]));
  return handles.flatMap((h) => byHandle.get(h) ?? []);
}

export async function commentEvent(
  ctx: Ctx,
  type: "comment.created" | "comment.edited" | "comment.deleted",
  actorId: string,
  comment: CommentsTable,
): Promise<void> {
  const mentions = type === "comment.deleted" ? [] : await mentionedUsers(ctx, comment.body);
  await appendEvent(ctx, {
    type,
    pageId: comment.page_id,
    actorId,
    payload: {
      page: comment.page_id,
      thread: comment.thread_id,
      comment: comment.id,
      parent: comment.parent_id,
      mentions,
    },
  });
}

export async function threadEvent(
  ctx: Ctx,
  type: "thread.resolved" | "thread.reopened",
  actorId: string,
  root: CommentsTable,
): Promise<void> {
  await appendEvent(ctx, {
    type,
    pageId: root.page_id,
    actorId,
    payload: { page: root.page_id, thread: root.thread_id },
  });
}

export async function reactionEvent(
  ctx: Ctx,
  type: "reaction.added" | "reaction.removed",
  actorId: string,
  comment: CommentsTable,
  name: string,
): Promise<void> {
  await appendEvent(ctx, {
    type,
    pageId: comment.page_id,
    actorId,
    payload: { page: comment.page_id, thread: comment.thread_id, comment: comment.id, name },
  });
}

/** `handoff.*`: ids, the effective state after the change and the target; never notes (D21). */
export async function handoffEvent(
  ctx: Ctx,
  type: "handoff.created" | "handoff.updated",
  actorId: string,
  row: HandoffsTable,
  state: string,
): Promise<void> {
  await appendEvent(ctx, {
    type,
    pageId: row.page_id,
    actorId,
    payload: {
      page: row.page_id,
      thread: row.thread_id,
      handoff: row.id,
      state,
      target: row.target_user_id,
    },
  });
}
