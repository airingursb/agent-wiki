/**
 * Comments, threads and reactions (§11.1, D32, api/openapi.yaml › comments).
 * Who may do what is decided in `core/permissions.ts`: `canRead` to see,
 * `commentDenial` to comment, reply and react, `canEdit` / `canManage` for
 * resolving and moderating. Bodies and anchors are stored as given and shown
 * as text; the server never re-anchors, it only hints (§11.3, D17).
 */
import {
  type Actor,
  API_PREFIX,
  AwikiError,
  type CommentsMode,
  canEdit,
  canManage,
  commentDenial,
  hasScope,
  isId,
  isReactionName,
  MAX_ANCHOR_BYTES,
  MAX_COMMENT_BODY,
  parseAnchor,
  type ReactionName,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import type { CommentsTable } from "../db/schema.js";
import { requireUser } from "../http/auth.js";
import { encodeCursor, jsonBody, pageQuery } from "../http/body.js";
import { commentJson, commentsJson } from "../http/comment-json.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { handoffsJson } from "../http/handoff-json.js";
import { idempotentWrite } from "../http/idempotent.js";
import { LiveHints } from "../http/live-hint.js";
import { displayOf } from "../http/page-json.js";
import {
  denialError,
  type LoadedPage,
  loadPage,
  parseVersionSelector,
  resolveVersion,
} from "../http/pages.js";
import { FixedWindowLimiter } from "../http/rate-limit.js";
import { croppable, noBrowser } from "../jobs/export.js";
import { commentEvent, reactionEvent, threadEvent } from "../store/comment-events.js";
import {
  addReaction,
  createComment,
  deleteComment,
  editComment,
  getComment,
  listThreads,
  removeReaction,
  setThreadState,
} from "../store/comments.js";
import type { Ctx } from "../store/context.js";
import { cropKind, enqueueCrop, getExport } from "../store/exports.js";
import { latestHandoffs } from "../store/handoffs.js";
import { readCtx, transaction } from "../store/tx.js";
import { getVersion } from "../store/versions.js";
import { sendExport } from "./exports.js";
import { rawJson } from "./pages.js";

/** New comments per user: generous for people, a brake for runaway agents. */
export const COMMENTS_PER_MINUTE = 30;

function commentNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No comment ${id} that you can see.`, {
    hint: "List a page's comments with `awiki comments <page>`.",
  });
}

/** Can this actor comment on the page? Throws the reason when not. */
function assertCanComment(actor: Actor, loaded: LoadedPage) {
  const mode = displayOf(loaded.page).comments as CommentsMode;
  const denial = commentDenial(actor, loaded.access, mode);
  if (!denial) return;
  if (denial.code === "forbidden" && denial.reason === "comments_off") {
    throw new AwikiError("forbidden", "Comments are turned off on this page.", {
      hint: "Its owner or an editor can turn them on in the page's display settings.",
      details: { need: "comment", reason: "comments_off" },
    });
  }
  throw denialError(denial, loaded.page);
}

function body(raw: Record<string, unknown>): string {
  const v = raw.body;
  if (typeof v !== "string" || v.trim() === "" || v.length > MAX_COMMENT_BODY) {
    throw new AwikiError(
      "invalid_argument",
      `\`body\` must be 1–${MAX_COMMENT_BODY} characters of Markdown.`,
      {
        details: { field: "body", reason: v === undefined ? "missing" : "invalid" },
      },
    );
  }
  return v;
}

function onlyKeys(raw: Record<string, unknown>, allowed: string[]) {
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) {
      throw new AwikiError("invalid_argument", `Unknown field \`${k}\`.`, {
        details: { field: k, reason: "unknown" },
      });
    }
  }
}

export function commentRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);
  const hints = new LiveHints(deps.blobs);
  const posting = new FixedWindowLimiter(
    { limit: COMMENTS_PER_MINUTE, windowMs: 60_000 },
    deps.clock,
  );
  const viewer = (c: Context<AppEnv>) => {
    const a = c.get("auth").actor;
    return a.kind === "user" ? a.userId : null;
  };

  /** The comment (not deleted unless allowed) and its page, readable by the actor; else 404. */
  async function loadComment(
    ctx: Ctx,
    actor: Actor,
    id: string,
    o: { allowDeleted?: boolean } = {},
  ): Promise<{ comment: CommentsTable; loaded: LoadedPage }> {
    const comment = isId("comment", id) ? await getComment(ctx, id) : undefined;
    if (!comment || (comment.deleted_at !== null && !o.allowDeleted)) throw commentNotFound(id);
    const loaded = await loadPage(ctx, actor, comment.page_id, "read").catch(() => {
      throw commentNotFound(id);
    });
    return { comment, loaded };
  }

  /** The thread and the version its anchor was made on, when there is something to photograph. */
  async function cropOf(c: Context<AppEnv>, ctx: Ctx) {
    const actor = c.get("auth").actor;
    const id = c.req.param("comment_id") ?? "";
    const { comment } = await loadComment(ctx, actor, id, { allowDeleted: true });
    const root = comment.parent_id === null ? comment : await getComment(ctx, comment.thread_id);
    const version =
      root?.anchor_version_id && croppable(root.anchor)
        ? await getVersion(ctx, root.anchor_version_id)
        : undefined;
    if (!root || !version) {
      throw new AwikiError(
        "invalid_argument",
        "Only comments on an element, an image or a slide have a picture.",
        {
          hint: "This one is on text or on the whole page: `anchor` says which.",
          details: { field: "comment_id", reason: "no_crop" },
        },
      );
    }
    return { root, version };
  }

  app.post(`${P}/comments/:comment_id/crop`, async (c) => {
    const ctx = read();
    const { root, version } = await cropOf(c, ctx);
    const row = await getExport(ctx, version.id, cropKind(root.id));
    const answer = (state: "pending" | "ready" | "failed") => ({
      state,
      comment: root.id,
      version: { id: version.id, number: version.number },
      size: row?.size ?? null,
      url: row ? `${P}/comments/${root.id}/crop` : null,
    });
    if (row) return c.json(answer("ready"));
    if (!deps.chromium) throw noBrowser("pictures of comments");
    const job = await transaction(deps.db, (tx) => enqueueCrop(tx, root.id), deps.clock);
    return job.state === "failed" ? c.json(answer("failed")) : c.json(answer("pending"), 202);
  });

  app.get(`${P}/comments/:comment_id/crop`, async (c) => {
    const ctx = read();
    const { root, version } = await cropOf(c, ctx);
    const row = await getExport(ctx, version.id, cropKind(root.id));
    if (!row) {
      throw new AwikiError("not_found", `There is no picture for ${root.id} yet.`, {
        hint: "Ask for it with `POST /comments/{comment_id}/crop` first.",
        details: { reason: "not_made" },
      });
    }
    return sendExport(c, deps, row, "inline", true);
  });

  app.get(`${P}/pages/:page_id/comments`, async (c) => {
    const actor = c.get("auth").actor;
    const ctx = read();
    const loaded = await loadPage(ctx, actor, c.req.param("page_id"), "read");
    const state = c.req.query("state") ?? "all";
    if (state !== "open" && state !== "resolved" && state !== "all") {
      throw new AwikiError("invalid_argument", "`state` must be open, resolved or all.", {
        details: { field: "state", reason: "invalid" },
      });
    }
    const hint = c.req.query("found_in_live") ?? "false";
    if (hint !== "true" && hint !== "false") {
      throw new AwikiError("invalid_argument", "`found_in_live` must be true or false.", {
        details: { field: "found_in_live", reason: "invalid" },
      });
    }
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const threads = await listThreads(ctx, loaded.page.id, {
      limit,
      ...(state === "all" ? {} : { state }),
      ...(cursor ? { after: { createdAt: cursor.c, id: cursor.i } } : {}),
    });
    const shown = threads.slice(0, limit);
    const toJson = await commentsJson(
      ctx,
      shown.flatMap((t) => [t.root, ...t.replies]),
      viewer(c),
    );
    const handoffs = await latestHandoffs(
      ctx,
      shown.map((t) => t.root.id),
    );
    const handoffJson = await handoffsJson(ctx, [...handoffs.values()]);
    const roots = shown.map((t) => t.root);
    const inLive = hint === "true" ? await hints.forThreads(ctx, loaded.page, roots) : null;
    const last = roots[roots.length - 1];
    return c.json({
      items: shown.map((t) => {
        const h = handoffs.get(t.root.id);
        return {
          ...toJson(t.root),
          replies: t.replies.map(toJson),
          handoff: h ? handoffJson(h) : null,
          ...(inLive ? { found_in_live: inLive.get(t.root.id) ?? null } : {}),
        };
      }),
      next_cursor:
        threads.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  app.post(`${P}/pages/:page_id/comments`, async (c) => {
    const auth = requireUser(c);
    const { raw, body: b } = await rawJson(c);
    onlyKeys(b, ["body", "anchor", "version", "parent_id"]);
    const text = body(b);
    const parentId = b.parent_id;
    if (parentId !== undefined && (typeof parentId !== "string" || !isId("comment", parentId))) {
      throw new AwikiError("invalid_argument", "`parent_id` must be a comment id (cm_…).", {
        details: { field: "parent_id", reason: "pattern" },
      });
    }
    if (parentId !== undefined && (b.anchor !== undefined || b.version !== undefined)) {
      throw new AwikiError("invalid_argument", "Replies take no `anchor` or `version`.", {
        hint: "Anchors belong to the thread's first comment.",
        details: { field: b.anchor !== undefined ? "anchor" : "version", reason: "reply" },
      });
    }
    let anchor: string | undefined;
    if (b.anchor !== undefined) {
      const parsed = parseAnchor(b.anchor);
      anchor = parsed ? JSON.stringify(parsed) : undefined;
      if (!anchor || new TextEncoder().encode(anchor).length > MAX_ANCHOR_BYTES) {
        throw new AwikiError("invalid_argument", "`anchor` is not a valid anchor.", {
          hint: "See Anchor in the API description: page, text, element, image or slide, at most 4 KiB.",
          details: { field: "anchor", reason: "invalid" },
        });
      }
    }
    if (b.version !== undefined && typeof b.version !== "string") {
      throw new AwikiError("invalid_argument", "`version` must be 3, v3 or a version id.", {
        details: { field: "version", reason: "pattern" },
      });
    }
    const version = typeof b.version === "string" ? parseVersionSelector(b.version) : undefined;
    const pageId = c.req.param("page_id");
    // Checked before the idempotency record, so a refused request is not replayed.
    const ctx = read();
    const loaded = await loadPage(ctx, auth.actor, pageId, "read");
    assertCanComment(auth.actor, loaded);
    posting.check(auth.user.id);
    posting.hit(auth.user.id);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /pages/${pageId}/comments`, rawBody: raw },
      async (tx) => {
        let parent: CommentsTable | undefined;
        if (typeof parentId === "string") {
          parent = await getComment(tx, parentId);
          if (!parent || parent.page_id !== loaded.page.id) throw commentNotFound(parentId);
        }
        const v = parent ? undefined : await resolveVersion(tx, loaded.page, version);
        const row = await createComment(tx, {
          pageId: loaded.page.id,
          authorId: auth.user.id,
          tokenId: auth.token?.id ?? null,
          body: text,
          ...(parent ? { parent } : {}),
          ...(anchor ? { anchor } : {}),
          ...(v ? { anchorVersionId: v.id } : {}),
        });
        await commentEvent(tx, "comment.created", auth.user.id, row);
        return { status: 201, body: await commentJson(tx, row, auth.user.id) };
      },
    );
  });

  app.patch(`${P}/comments/:comment_id`, async (c) => {
    const auth = requireUser(c);
    const b = await jsonBody(c);
    onlyKeys(b, ["body"]);
    const text = body(b);
    const out = await transaction(
      deps.db,
      async (tx) => {
        const { comment, loaded } = await loadComment(tx, auth.actor, c.req.param("comment_id"));
        if (comment.author_id !== auth.user.id) {
          throw new AwikiError("forbidden", "Only its author can edit a comment.", {
            details: { need: "author" },
          });
        }
        assertCanComment(auth.actor, loaded);
        const edited = await editComment(tx, comment, text);
        await commentEvent(tx, "comment.edited", auth.user.id, edited);
        return commentJson(tx, edited, auth.user.id);
      },
      deps.clock,
    );
    return c.json(out);
  });

  app.delete(`${P}/comments/:comment_id`, async (c) => {
    const auth = requireUser(c);
    await transaction(
      deps.db,
      async (tx) => {
        const { comment, loaded } = await loadComment(tx, auth.actor, c.req.param("comment_id"), {
          allowDeleted: true,
        });
        const mine = comment.author_id === auth.user.id && hasScope(auth.actor, "comment");
        if (!mine && !canManage(auth.actor, loaded.access)) {
          throw new AwikiError(
            "forbidden",
            "Only its author or the page's managers can delete it.",
            {
              details: { need: "manage" },
            },
          );
        }
        if (await deleteComment(tx, comment)) {
          await commentEvent(tx, "comment.deleted", auth.user.id, comment);
        }
      },
      deps.clock,
    );
    return c.body(null, 204);
  });

  async function changeState(c: Context<AppEnv>, resolve: boolean) {
    const auth = requireUser(c);
    let note: string | null = null;
    if (resolve && c.req.header("content-type")?.includes("json")) {
      const b = await jsonBody(c).catch(() => ({}) as Record<string, unknown>);
      onlyKeys(b, ["note"]);
      if (b.note !== undefined && b.note !== null) {
        if (typeof b.note !== "string" || b.note.length > 500) {
          throw new AwikiError("invalid_argument", "`note` is at most 500 characters.", {
            details: { field: "note", reason: "invalid" },
          });
        }
        note = b.note.trim() || null;
      }
    }
    const out = await transaction(
      deps.db,
      async (tx) => {
        const { comment, loaded } = await loadComment(
          tx,
          auth.actor,
          c.req.param("comment_id") ?? "",
          { allowDeleted: true },
        );
        const root = comment.parent_id === null ? comment : await getComment(tx, comment.thread_id);
        if (!root) throw commentNotFound(comment.thread_id);
        const author = root.author_id === auth.user.id && hasScope(auth.actor, "comment");
        if (!author && !canEdit(auth.actor, loaded.access)) {
          throw new AwikiError(
            "forbidden",
            "Only the thread's author or the page's editors can resolve it.",
            { details: { need: "edit" } },
          );
        }
        const next = await setThreadState(
          tx,
          root,
          resolve ? { state: "resolved", by: auth.user.id, note } : { state: "open" },
        );
        if (next.state !== root.state) {
          await threadEvent(
            tx,
            resolve ? "thread.resolved" : "thread.reopened",
            auth.user.id,
            root,
          );
        }
        return commentJson(tx, next, auth.user.id);
      },
      deps.clock,
    );
    return c.json(out);
  }
  app.post(`${P}/comments/:comment_id/resolve`, (c) => changeState(c, true));
  app.post(`${P}/comments/:comment_id/reopen`, (c) => changeState(c, false));

  function reactionName(c: Context<AppEnv>): ReactionName {
    const name = c.req.param("name") ?? "";
    if (!isReactionName(name)) {
      throw new AwikiError("not_found", `No reaction named "${name}".`, {
        hint: "Reactions are +1, -1, heart, tada, laugh, confused, eyes, rocket and check.",
      });
    }
    return name;
  }

  app.put(`${P}/comments/:comment_id/reactions/:name`, async (c) => {
    const auth = requireUser(c);
    const name = reactionName(c);
    await transaction(
      deps.db,
      async (tx) => {
        const { comment, loaded } = await loadComment(tx, auth.actor, c.req.param("comment_id"));
        assertCanComment(auth.actor, loaded);
        if (await addReaction(tx, comment.id, auth.user.id, name)) {
          await reactionEvent(tx, "reaction.added", auth.user.id, comment, name);
        }
      },
      deps.clock,
    );
    return c.body(null, 204);
  });

  app.delete(`${P}/comments/:comment_id/reactions/:name`, async (c) => {
    const auth = requireUser(c);
    const name = reactionName(c);
    await transaction(
      deps.db,
      async (tx) => {
        const { comment } = await loadComment(tx, auth.actor, c.req.param("comment_id"), {
          allowDeleted: true,
        });
        if (await removeReaction(tx, comment.id, auth.user.id, name)) {
          await reactionEvent(tx, "reaction.removed", auth.user.id, comment, name);
        }
      },
      deps.clock,
    );
    return c.body(null, 204);
  });
}
