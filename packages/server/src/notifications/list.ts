/**
 * A person's notifications (§15.4, D40), worked out from the outbox and the
 * grants when they look. Nothing is stored about one, so losing access to a
 * page, or its comment being deleted, takes it away (hard rule 9).
 *
 * The SQL narrows events to those that may concern the person; `concerns`
 * then decides per event, and access is checked per page through the one read
 * predicate, before anything is counted or cut into pages.
 */
import { type Actor, manageDenial, readDenial } from "@awiki/core";
import type { Selectable } from "kysely";
import type { CommentsTable, EventsTable, HandoffsTable, PagesTable } from "../db/schema.js";
import { type Ctx, json } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";

const DAY = 24 * 60 * 60 * 1000;
/** Older ones aren't listed. */
export const NOTIFICATION_DAYS = 90;
/** `unread` stops counting here. */
export const MAX_UNREAD = 100;
const EXCERPT = 200;
const CHUNK = 100;

export type NotificationKind =
  | "mention"
  | "reply"
  | "comment"
  | "resolved"
  | "handoff"
  | "handoff_result"
  | "published"
  | "shared"
  | "access_request";

export interface Notification {
  id: string;
  kind: NotificationKind;
  createdAt: number;
  page: PagesTable;
  actorId: string;
  thread: string | null;
  comment: string | null;
  excerpt: string | null;
  handoff: string | null;
  version: { id: string; number: number } | null;
  scope: "read" | "edit" | null;
}

/** Where a page of the list ended: newest first, then by id. */
export interface NotificationCursor {
  t: number;
  i: string;
}

const TYPES = [
  "comment.created",
  "thread.resolved",
  "handoff.created",
  "handoff.updated",
  "page.published",
  "access.requested",
];

type EventRow = Selectable<EventsTable>;
type Found = Omit<Notification, "page"> & { pageId: string; needsManage?: boolean };

const line = (text: string | null | undefined): string | null => {
  const one = text?.replace(/\s+/g, " ").trim();
  if (!one) return null;
  const chars = Array.from(one);
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT - 1).join("")}…` : one;
};

const before = (n: { createdAt: number; id: string }, c: NotificationCursor) =>
  n.createdAt < c.t || (n.createdAt === c.t && n.id < c.i);
const newestFirst = (a: { createdAt: number; id: string }, b: { createdAt: number; id: string }) =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1);

/** Events that may concern `userId`, newest first. */
function eventRows(ctx: Ctx, userId: string, since: number, cursor: NotificationCursor | null) {
  let q = ctx.q
    .selectFrom("events")
    .selectAll()
    .where("type", "in", TYPES)
    .where("actor_id", "!=", userId)
    .where("created_at", ">", since)
    .where((eb) =>
      eb.or([
        // Mentions, handoff targets: their id is in the payload.
        eb("payload", "like", `%"${userId}"%`),
        eb("type", "=", "access.requested"),
        eb("page_id", "in", eb.selectFrom("pages").select("id").where("owner_id", "=", userId)),
        eb(
          "page_id",
          "in",
          eb.selectFrom("subscriptions").select("page_id").where("user_id", "=", userId),
        ),
        eb(
          "page_id",
          "in",
          eb.selectFrom("comments").select("page_id").where("author_id", "=", userId),
        ),
        eb(
          "page_id",
          "in",
          eb.selectFrom("handoffs").select("page_id").where("requested_by", "=", userId),
        ),
      ]),
    );
  if (cursor) {
    const c = cursor;
    q = q.where((eb) =>
      eb.or([eb("created_at", "<", c.t), eb.and([eb("created_at", "=", c.t), eb("id", "<", c.i)])]),
    );
  }
  return q.orderBy("created_at", "desc").orderBy("id", "desc").limit(CHUNK).execute();
}

/** The events of one chunk that concern `userId`, each as one notification. */
async function concerns(ctx: Ctx, userId: string, rows: EventRow[]): Promise<Found[]> {
  const data = rows.map((r) => json.parse<Record<string, unknown>>(r.payload));
  const all = (key: string) => [
    ...new Set(data.flatMap((d) => (typeof d[key] === "string" ? [d[key] as string] : []))),
  ];
  const pageIds = [...new Set(rows.flatMap((r) => (r.page_id ? [r.page_id] : [])))];
  const threadIds = all("thread");
  const commentIds = [...new Set([...all("comment"), ...threadIds])];
  const handoffIds = all("handoff");

  const owned = await ctx.q
    .selectFrom("pages")
    .select("id")
    .where("id", "in", pageIds)
    .where("owner_id", "=", userId)
    .execute();
  const followed = await ctx.q
    .selectFrom("subscriptions")
    .select(["page_id", "created_at"])
    .where("page_id", "in", pageIds)
    .where("user_id", "=", userId)
    .execute();
  const comments = commentIds.length
    ? await ctx.q.selectFrom("comments").selectAll().where("id", "in", commentIds).execute()
    : [];
  // When I first wrote in a thread: replies from before that aren't to me.
  const joined = threadIds.length
    ? await ctx.q
        .selectFrom("comments")
        .select((eb) => ["thread_id", eb.fn.min("created_at").as("at")])
        .where("thread_id", "in", threadIds)
        .where("author_id", "=", userId)
        .groupBy("thread_id")
        .execute()
    : [];
  const handoffs = await ctx.q
    .selectFrom("handoffs")
    .selectAll()
    .where((eb) =>
      eb.or([
        ...(handoffIds.length ? [eb("id", "in", handoffIds)] : []),
        ...(threadIds.length ? [eb("thread_id", "in", threadIds)] : []),
        eb.lit(false),
      ]),
    )
    .execute();

  // Since when a page's news concern me: always for my own, from then on for one I follow.
  const from = new Map([
    ...followed.map((r) => [r.page_id, r.created_at] as const),
    ...owned.map((r) => [r.id, 0] as const),
  ]);
  const comment = new Map<string, CommentsTable>(comments.map((c) => [c.id, c]));
  const since = new Map(joined.map((r) => [r.thread_id, Number(r.at)]));
  const handoff = new Map<string, HandoffsTable>(handoffs.map((h) => [h.id, h]));

  // Finishing a handoff also replies in its thread and resolves it. Whoever asked
  // for it is told once, with the result.
  const partOfResult = (row: EventRow, thread: unknown) =>
    handoffs.some(
      (h) =>
        h.thread_id === thread &&
        h.requested_by === userId &&
        h.state === "done" &&
        h.updated_at === row.created_at,
    );

  return rows.flatMap((row, i): Found[] => {
    const d = data[i] as Record<string, unknown>;
    if (!row.page_id || !row.actor_id) return [];
    const mine = (from.get(row.page_id) ?? Number.POSITIVE_INFINITY) <= row.created_at;
    const found = (kind: NotificationKind, more: Partial<Found> = {}): Found[] => [
      {
        id: row.id,
        kind,
        createdAt: row.created_at,
        pageId: row.page_id as string,
        actorId: row.actor_id as string,
        thread: typeof d.thread === "string" ? d.thread : null,
        comment: null,
        excerpt: null,
        handoff: null,
        version: null,
        scope: null,
        ...more,
      },
    ];
    const h = typeof d.handoff === "string" ? handoff.get(d.handoff) : undefined;
    switch (row.type) {
      case "comment.created": {
        const c = comment.get(d.comment as string);
        if (!c || c.deleted_at !== null || partOfResult(row, c.thread_id)) return [];
        const about = { comment: c.id, excerpt: line(c.body) };
        if (Array.isArray(d.mentions) && d.mentions.includes(userId)) {
          return found("mention", about);
        }
        const at = since.get(c.thread_id);
        if (c.parent_id && at !== undefined && at <= row.created_at) return found("reply", about);
        return mine ? found("comment", about) : [];
      }
      case "thread.resolved": {
        const root = comment.get(d.thread as string);
        if (!root || root.author_id !== userId || root.deleted_at !== null) return [];
        return partOfResult(row, root.id)
          ? []
          : found("resolved", { excerpt: line(root.resolved_note) ?? line(root.body) });
      }
      case "handoff.created":
        return h && h.target_user_id === userId
          ? found("handoff", { handoff: h.id, excerpt: line(h.note) })
          : [];
      case "handoff.updated":
        return h && h.requested_by === userId && (d.state === "done" || d.state === "failed")
          ? found("handoff_result", { handoff: h.id, excerpt: line(h.agent_note) })
          : [];
      case "page.published":
        return mine
          ? found("published", {
              version: d.version as { id: string; number: number },
              excerpt: line(d.note as string | null),
            })
          : [];
      case "access.requested":
        return found("access_request", {
          needsManage: true,
          scope: d.scope === "edit" ? "edit" : "read",
        });
      default:
        return [];
    }
  });
}

/** Grants someone else gave `userId`: what `shared` is made from (D40). */
async function shares(ctx: Ctx, userId: string, since: number): Promise<Found[]> {
  const rows = await ctx.q
    .selectFrom("grants")
    .selectAll()
    .where("user_id", "=", userId)
    .where("granted_by", "!=", userId)
    .where("created_at", ">", since)
    .execute();
  return rows
    .map((g) => ({
      id: `shared:${g.page_id}`,
      kind: "shared" as const,
      createdAt: g.created_at,
      pageId: g.page_id,
      actorId: g.granted_by,
      thread: null,
      comment: null,
      excerpt: null,
      handoff: null,
      version: null,
      scope: g.scope,
    }))
    .sort(newestFirst);
}

/** Every notification of `userId` they may see now, newest first, read lazily. */
async function* notifications(
  ctx: Ctx,
  actor: Actor,
  userId: string,
  after: NotificationCursor | null,
  newerThan: number,
): AsyncGenerator<Notification> {
  const since = Math.max(newerThan, ctx.now() - NOTIFICATION_DAYS * DAY);
  const pages = new Map<string, Promise<{ page: PagesTable; manage: boolean } | null>>();
  const readable = (id: string) => {
    let p = pages.get(id);
    if (!p) {
      p = loadPageAccess(ctx, actor, id).then((l) =>
        l && readDenial(actor, l.access) === null
          ? { page: l.page, manage: manageDenial(actor, l.access, "settings") === null }
          : null,
      );
      pages.set(id, p);
    }
    return p;
  };
  async function* visible(list: Found[]): AsyncGenerator<Notification> {
    for (const { pageId, needsManage, ...n } of list) {
      const seen = await readable(pageId);
      if (seen && (!needsManage || seen.manage)) yield { ...n, page: seen.page };
    }
  }

  let shared = (await shares(ctx, userId, since)).filter((s) => !after || before(s, after));
  let cursor = after;
  for (;;) {
    const rows = await eventRows(ctx, userId, since, cursor);
    const last = rows[rows.length - 1];
    const end = rows.length < CHUNK || !last;
    if (last) cursor = { t: last.created_at, i: last.id };
    const events = rows.length ? await concerns(ctx, userId, rows) : [];
    // Shares older than this chunk wait for the next one.
    const now = end ? shared : shared.filter((s) => !before(s, cursor as NotificationCursor));
    shared = shared.slice(now.length);
    yield* visible([...events, ...now].sort(newestFirst));
    if (end) return;
  }
}

export async function listNotifications(
  ctx: Ctx,
  actor: Actor,
  userId: string,
  o: { limit: number; after: NotificationCursor | null; newerThan: number },
): Promise<{ items: Notification[]; next: NotificationCursor | null }> {
  const items: Notification[] = [];
  for await (const n of notifications(ctx, actor, userId, o.after, o.newerThan)) {
    if (items.length === o.limit) {
      const last = items[items.length - 1] as Notification;
      return { items, next: { t: last.createdAt, i: last.id } };
    }
    items.push(n);
  }
  return { items, next: null };
}

/** How many are newer than `readAt`, up to `MAX_UNREAD`. */
export async function countUnread(
  ctx: Ctx,
  actor: Actor,
  userId: string,
  readAt: number,
): Promise<number> {
  let n = 0;
  for await (const _ of notifications(ctx, actor, userId, null, readAt)) {
    if (++n === MAX_UNREAD) break;
  }
  return n;
}

export async function markRead(ctx: Ctx, userId: string, upTo: number): Promise<void> {
  const at = Math.min(upTo, ctx.now());
  await ctx.q
    .updateTable("users")
    .set({ notifications_read_at: at })
    .where("id", "=", userId)
    .where((eb) =>
      eb.or([eb("notifications_read_at", "is", null), eb("notifications_read_at", "<", at)]),
    )
    .execute();
}
