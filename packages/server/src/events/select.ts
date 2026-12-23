import { type Actor, accessLevel, type PageAccess, readDenial } from "@awiki/core";
import type { Selectable } from "kysely";
import type { EventsTable } from "../db/schema.js";

type EventRow = Selectable<EventsTable>;

import type { Ctx } from "../store/context.js";
import { json } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";

/**
 * Choosing the events a receiver gets (§15.2, D37). Access is decided at
 * delivery, through the one read predicate (hard rule 6): an event goes out
 * only if the receiver can read its page now, or, for a deleted page, could
 * manage it (`readDenial` says `gone` exactly then).
 *
 * `access.*` events (D38) go further only to those who manage the page
 * (`accessLevel` is `manage`), and `access.decided` also to the requester
 * when it was approved: a rejection would confirm that the page exists.
 */

/** An event as the API shows it (`Event`). */
export interface EventJson {
  id: string;
  seq: number;
  type: string;
  page: string | null;
  actor: string | null;
  created_at: number;
  data: Record<string, unknown>;
}

export interface Selected {
  items: EventJson[];
  /** The last outbox row looked at; pass it as `after` next time. */
  lastSeq: number;
  /** True when the outbox may hold more rows past `lastSeq`. */
  more: boolean;
}

const CHUNK = 200;
/** A poll looks at no more than this many rows, so it stays cheap. */
const MAX_SCAN = 2000;

export function eventJson(row: EventRow): EventJson {
  return {
    id: row.id,
    seq: Number(row.seq),
    type: row.type,
    page: row.page_id,
    actor: row.actor_id,
    created_at: row.created_at,
    data: json.parse<Record<string, unknown>>(row.payload),
  };
}

/** Delivery checks per page, cached for one selection. */
function deliverable(ctx: Ctx, actor: Actor) {
  const cache = new Map<string, Promise<PageAccess | null>>();
  const access = (pageId: string) => {
    let p = cache.get(pageId);
    if (!p) {
      p = loadPageAccess(ctx, actor, pageId).then((loaded) => loaded?.access ?? null);
      cache.set(pageId, p);
    }
    return p;
  };
  return async (row: EventRow): Promise<boolean> => {
    if (row.page_id === null) return false;
    const a = await access(row.page_id);
    if (!a) return false;
    const denial = readDenial(actor, a);
    if (denial !== null && denial.code !== "gone") return false;
    if (!row.type.startsWith("access.")) return true;
    if (accessLevel(actor, a) === "manage") return true;
    if (row.type !== "access.decided" || actor.kind !== "user") return false;
    const d = json.parse<Record<string, unknown>>(row.payload);
    return d.state === "approved" && d.requester === actor.userId;
  };
}

type Filter = (rows: EventRow[]) => Promise<(row: EventRow) => boolean>;

async function select(
  ctx: Ctx,
  actor: Actor,
  o: { after: number; limit: number; types: Set<string> | null; pageId?: string },
  relevant: Filter,
): Promise<Selected> {
  const can = deliverable(ctx, actor);
  const items: EventJson[] = [];
  let lastSeq = o.after;
  let scanned = 0;
  while (scanned < MAX_SCAN) {
    let q = ctx.q.selectFrom("events").selectAll().where("seq", ">", lastSeq);
    if (o.pageId) q = q.where("page_id", "=", o.pageId);
    const rows = await q.orderBy("seq").limit(CHUNK).execute();
    if (rows.length === 0) return { items, lastSeq, more: false };
    const keep = await relevant(rows);
    for (const row of rows) {
      scanned++;
      lastSeq = Number(row.seq);
      if (o.types && !o.types.has(row.type)) continue;
      if (!keep(row) || !(await can(row))) continue;
      items.push(eventJson(row));
      if (items.length >= o.limit) return { items, lastSeq, more: true };
    }
    if (rows.length < CHUNK) return { items, lastSeq, more: false };
  }
  return { items, lastSeq, more: true };
}

/** Every event about one page (the caller has checked `canRead` on it). */
export function selectPageEvents(
  ctx: Ctx,
  actor: Actor,
  o: { pageId: string; after: number; limit: number; types: Set<string> | null },
): Promise<Selected> {
  return select(ctx, actor, o, async () => () => true);
}

/**
 * Events relevant to `userId`: about pages they own or follow, threads they
 * started or replied in, naming them in `mentions`, or about a handoff that
 * targets them or that they asked for; never their own.
 */
export function selectMyEvents(
  ctx: Ctx,
  actor: Actor,
  userId: string,
  o: { after: number; limit: number; types: Set<string> | null },
): Promise<Selected> {
  return select(ctx, actor, o, async (rows) => {
    const others = rows.filter((r) => r.actor_id !== userId && r.page_id !== null);
    const pageIds = [...new Set(others.map((r) => r.page_id as string))];
    const data = new Map(others.map((r) => [r.id, json.parse<Record<string, unknown>>(r.payload)]));
    const threadIds = [
      ...new Set(
        [...data.values()].flatMap((d) => (typeof d.thread === "string" ? [d.thread] : [])),
      ),
    ];
    const handoffIds = [
      ...new Set(
        [...data.values()].flatMap((d) => (typeof d.handoff === "string" ? [d.handoff] : [])),
      ),
    ];
    const [owned, followed, joined, requested] = await Promise.all([
      pageIds.length === 0
        ? []
        : ctx.q
            .selectFrom("pages")
            .select("id")
            .where("id", "in", pageIds)
            .where("owner_id", "=", userId)
            .execute(),
      pageIds.length === 0
        ? []
        : ctx.q
            .selectFrom("subscriptions")
            .select("page_id")
            .where("user_id", "=", userId)
            .where("page_id", "in", pageIds)
            .execute(),
      threadIds.length === 0
        ? []
        : ctx.q
            .selectFrom("comments")
            .select("thread_id")
            .distinct()
            .where("thread_id", "in", threadIds)
            .where("author_id", "=", userId)
            .execute(),
      handoffIds.length === 0
        ? []
        : ctx.q
            .selectFrom("handoffs")
            .select("id")
            .where("id", "in", handoffIds)
            .where("requested_by", "=", userId)
            .execute(),
    ]);
    const asked = new Set(requested.map((r) => r.id));
    const mine = new Set([...owned.map((r) => r.id), ...followed.map((r) => r.page_id)]);
    const threads = new Set(joined.map((r) => r.thread_id));
    return (row) => {
      const d = data.get(row.id);
      if (!d) return false; // my own, or not about a page
      // Who gets these is decided at delivery: the page's managers, and the requester on approval.
      if (row.type.startsWith("access.")) return true;
      if (mine.has(row.page_id as string)) return true;
      if (typeof d.thread === "string" && threads.has(d.thread)) return true;
      if (d.target === userId) return true;
      if (typeof d.handoff === "string" && asked.has(d.handoff)) return true;
      return Array.isArray(d.mentions) && d.mentions.includes(userId);
    };
  });
}
