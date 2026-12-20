/**
 * Comment threads and reactions (§11.1, D32). A thread is a root comment
 * (anchor, state) plus replies; deletes are soft so replies keep their place.
 * Permission checks happen in the routes, through `core/permissions.ts`.
 */
import { newId, REACTIONS, type ReactionName } from "@awiki/core";
import type { CommentsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

export function getComment(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("comments").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function createComment(
  ctx: Ctx,
  o: {
    pageId: string;
    authorId: string;
    tokenId: string | null;
    body: string;
    /** A comment in the thread being replied to. */
    parent?: CommentsTable;
    anchor?: string;
    anchorVersionId?: string;
  },
): Promise<CommentsTable> {
  const id = newId("comment");
  const root = !o.parent;
  const row: CommentsTable = {
    id,
    page_id: o.pageId,
    thread_id: o.parent ? o.parent.thread_id : id,
    parent_id: o.parent ? o.parent.id : null,
    author_id: o.authorId,
    token_id: o.tokenId,
    body: o.body,
    anchor: root ? (o.anchor ?? '{"type":"page"}') : null,
    anchor_version_id: root ? (o.anchorVersionId ?? null) : null,
    state: root ? "open" : null,
    resolved_by: null,
    resolved_note: null,
    resolved_at: null,
    created_at: ctx.now(),
    edited_at: null,
    deleted_at: null,
  };
  await ctx.q.insertInto("comments").values(row).execute();
  return row;
}

export interface ThreadRows {
  root: CommentsTable;
  replies: CommentsTable[];
}

/**
 * Threads on a page, oldest first, `limit + 1` roots so the caller can tell
 * whether there is a next page. Replies come oldest first.
 */
export async function listThreads(
  ctx: Ctx,
  pageId: string,
  o: {
    state?: "open" | "resolved";
    after?: { createdAt: number; id: string };
    limit: number;
  },
): Promise<ThreadRows[]> {
  let q = ctx.q
    .selectFrom("comments")
    .selectAll()
    .where("page_id", "=", pageId)
    .where("parent_id", "is", null);
  if (o.state) q = q.where("state", "=", o.state);
  if (o.after) {
    const a = o.after;
    q = q.where((eb) =>
      eb.or([
        eb("created_at", ">", a.createdAt),
        eb.and([eb("created_at", "=", a.createdAt), eb("id", ">", a.id)]),
      ]),
    );
  }
  const roots = await q
    .orderBy("created_at")
    .orderBy("id")
    .limit(o.limit + 1)
    .execute();
  if (roots.length === 0) return [];
  const replies = await ctx.q
    .selectFrom("comments")
    .selectAll()
    .where("page_id", "=", pageId)
    .where(
      "thread_id",
      "in",
      roots.map((r) => r.id),
    )
    .where("parent_id", "is not", null)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  return roots.map((root) => ({
    root,
    replies: replies.filter((r) => r.thread_id === root.id),
  }));
}

export async function editComment(ctx: Ctx, c: CommentsTable, body: string) {
  const at = ctx.now();
  await ctx.q.updateTable("comments").set({ body, edited_at: at }).where("id", "=", c.id).execute();
  return { ...c, body, edited_at: at };
}

/** Soft delete: the text goes, the place in the thread stays. */
export async function deleteComment(ctx: Ctx, c: CommentsTable): Promise<boolean> {
  if (c.deleted_at !== null) return false;
  await ctx.q
    .updateTable("comments")
    .set({ body: "", deleted_at: ctx.now() })
    .where("id", "=", c.id)
    .execute();
  return true;
}

export async function setThreadState(
  ctx: Ctx,
  root: CommentsTable,
  change: { state: "open" } | { state: "resolved"; by: string; note: string | null },
): Promise<CommentsTable> {
  const set =
    change.state === "open"
      ? { state: "open" as const, resolved_by: null, resolved_note: null, resolved_at: null }
      : {
          state: "resolved" as const,
          resolved_by: change.by,
          resolved_note: change.note,
          resolved_at: ctx.now(),
        };
  await ctx.q.updateTable("comments").set(set).where("id", "=", root.id).execute();
  return { ...root, ...set };
}

/** Adds a reaction; false when it was already there. */
export async function addReaction(
  ctx: Ctx,
  commentId: string,
  userId: string,
  name: ReactionName,
): Promise<boolean> {
  const r = await ctx.q
    .insertInto("reactions")
    .values({ comment_id: commentId, user_id: userId, name, created_at: ctx.now() })
    .onConflict((oc) => oc.columns(["comment_id", "user_id", "name"]).doNothing())
    .executeTakeFirst();
  return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
}

export async function removeReaction(
  ctx: Ctx,
  commentId: string,
  userId: string,
  name: ReactionName,
): Promise<boolean> {
  const r = await ctx.q
    .deleteFrom("reactions")
    .where("comment_id", "=", commentId)
    .where("user_id", "=", userId)
    .where("name", "=", name)
    .executeTakeFirst();
  return Number(r.numDeletedRows) > 0;
}

export interface ReactionSummary {
  name: ReactionName;
  count: number;
  mine: boolean;
}

/** Reactions per comment, in the fixed order of `REACTIONS`. */
export async function reactionsFor(
  ctx: Ctx,
  commentIds: string[],
  viewerId: string | null,
): Promise<Map<string, ReactionSummary[]>> {
  const out = new Map<string, ReactionSummary[]>();
  if (commentIds.length === 0) return out;
  const rows = await ctx.q
    .selectFrom("reactions")
    .select(["comment_id", "user_id", "name"])
    .where("comment_id", "in", commentIds)
    .execute();
  for (const id of commentIds) {
    const mine = rows.filter((r) => r.comment_id === id);
    const list: ReactionSummary[] = [];
    for (const name of REACTIONS) {
      const of = mine.filter((r) => r.name === name);
      if (of.length)
        list.push({ name, count: of.length, mine: of.some((r) => r.user_id === viewerId) });
    }
    out.set(id, list);
  }
  return out;
}
