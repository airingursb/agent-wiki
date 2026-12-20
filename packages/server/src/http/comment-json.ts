/** Comment rows → `Comment` / `Thread` JSON (api/openapi.yaml › comments). */
import type { CommentsTable } from "../db/schema.js";
import { type ReactionSummary, reactionsFor } from "../store/comments.js";
import type { Ctx } from "../store/context.js";
import { getUser } from "../store/users.js";
import { getVersion } from "../store/versions.js";
import { userRef } from "./serialize.js";

/** Comment rows → `Comment` JSON, with authors, versions and reactions looked up once. */
export async function commentsJson(ctx: Ctx, rows: CommentsTable[], viewerId: string | null) {
  const userIds = new Set<string>();
  for (const r of rows) {
    userIds.add(r.author_id);
    if (r.resolved_by) userIds.add(r.resolved_by);
  }
  const users = new Map<string, ReturnType<typeof userRef>>();
  for (const id of userIds) {
    const u = await getUser(ctx, id);
    users.set(id, u ? userRef(u) : { id, handle: "unknown", display_name: "Unknown user" });
  }
  const versions = new Map<string, { id: string; number: number }>();
  for (const r of rows) {
    if (r.anchor_version_id && !versions.has(r.anchor_version_id)) {
      const v = await getVersion(ctx, r.anchor_version_id);
      if (v) versions.set(v.id, { id: v.id, number: v.number });
    }
  }
  const reactions = await reactionsFor(
    ctx,
    rows.map((r) => r.id),
    viewerId,
  );
  return (r: CommentsTable) => one(r, users, versions, reactions.get(r.id) ?? []);
}

function one(
  r: CommentsTable,
  users: Map<string, ReturnType<typeof userRef>>,
  versions: Map<string, { id: string; number: number }>,
  reactions: ReactionSummary[],
) {
  const out: Record<string, unknown> = {
    id: r.id,
    page_id: r.page_id,
    thread_id: r.thread_id,
    parent_id: r.parent_id,
    author: users.get(r.author_id),
    body: r.deleted_at === null ? r.body : "",
    reactions: r.deleted_at === null ? reactions : [],
    created_at: r.created_at,
    edited_at: r.edited_at,
    deleted: r.deleted_at !== null,
  };
  if (r.parent_id === null) {
    let anchor: unknown = { type: "page" };
    try {
      anchor = JSON.parse(r.anchor ?? '{"type":"page"}');
    } catch {
      // Stored anchors were validated on the way in; keep the page anchor if one isn't.
    }
    out.anchor = anchor;
    const v = r.anchor_version_id ? versions.get(r.anchor_version_id) : undefined;
    if (v) out.anchor_version = v;
    out.state = r.state;
    out.resolved =
      r.state === "resolved" && r.resolved_by && r.resolved_at !== null
        ? { by: users.get(r.resolved_by), note: r.resolved_note, at: r.resolved_at }
        : null;
  }
  return out;
}

export async function commentJson(ctx: Ctx, row: CommentsTable, viewerId: string | null) {
  return (await commentsJson(ctx, [row], viewerId))(row);
}
