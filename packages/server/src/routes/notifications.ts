/** `GET /notifications`, `POST /notifications/read` (§15.4, D40, api/openapi.yaml › notifications). */
import { API_PREFIX, AwikiError } from "@awiki/core";
import type { Context, Hono } from "hono";
import { requireScope } from "../http/auth.js";
import { encodeCursor, field, jsonBody, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv, Auth } from "../http/env.js";
import { userRef } from "../http/serialize.js";
import {
  countUnread,
  listNotifications,
  markRead,
  type Notification,
  type NotificationCursor,
} from "../notifications/list.js";
import type { Ctx } from "../store/context.js";
import { getSpace } from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser } from "../store/users.js";

export function notificationRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = `${API_PREFIX}/notifications`;
  const signedIn = (c: Context<AppEnv>) =>
    requireScope(c, "read") as Auth & { user: NonNullable<Auth["user"]> };
  const readAt = async (ctx: Ctx, userId: string) =>
    (await getUser(ctx, userId))?.notifications_read_at ?? 0;

  async function toJson(ctx: Ctx, n: Notification, seenUpTo: number) {
    const actor = await getUser(ctx, n.actorId);
    const space = await getSpace(ctx, n.page.space_id);
    const handoff = n.handoff
      ? await ctx.q
          .selectFrom("handoffs")
          .select(["id", "state"])
          .where("id", "=", n.handoff)
          .executeTakeFirst()
      : undefined;
    return {
      id: n.id,
      kind: n.kind,
      created_at: n.createdAt,
      unread: n.createdAt > seenUpTo,
      page: {
        id: n.page.id,
        title: n.page.title,
        address: `awiki://${space?.name ?? "unknown"}/${n.page.slug}`,
        url: new URL(`/p/${n.page.id}`, deps.config.publicUrl).toString(),
      },
      actor: actor
        ? userRef(actor)
        : { id: n.actorId, handle: "unknown", display_name: "Unknown user" },
      thread: n.thread,
      comment: n.comment,
      excerpt: n.excerpt,
      handoff: handoff ?? null,
      version: n.version,
      scope: n.scope,
    };
  }

  app.get(P, async (c) => {
    const { actor, user } = signedIn(c);
    const { limit, cursor } = pageQuery<NotificationCursor>(c);
    const only = c.req.query("unread");
    if (only !== undefined && only !== "true" && only !== "false") {
      throw new AwikiError("invalid_argument", "`unread` must be true or false.", {
        details: { field: "unread", reason: "invalid" },
      });
    }
    const ctx = readCtx(deps.db, deps.clock);
    const seen = await readAt(ctx, user.id);
    const { items, next } = await listNotifications(ctx, actor, user.id, {
      limit,
      after: cursor ?? null,
      newerThan: only === "true" ? seen : 0,
    });
    return c.json({
      items: await Promise.all(items.map((n) => toJson(ctx, n, seen))),
      next_cursor: next ? encodeCursor(next) : null,
      unread: await countUnread(ctx, actor, user.id, seen),
    });
  });

  app.post(`${P}/read`, async (c) => {
    const { actor, user } = signedIn(c);
    const upTo = field.timestampOrNull(await jsonBody(c), "up_to");
    if (upTo === null) {
      throw new AwikiError("invalid_argument", "`up_to` is required.", {
        hint: "Pass the `created_at` of the newest notification you showed.",
        details: { field: "up_to", reason: "missing" },
      });
    }
    await transaction(deps.db, (tx) => markRead(tx, user.id, upTo), deps.clock);
    const ctx = readCtx(deps.db, deps.clock);
    return c.json({
      unread: await countUnread(ctx, actor, user.id, await readAt(ctx, user.id)),
    });
  });
}
