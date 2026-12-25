/**
 * Access requests (§12.10, D38): a signed-in user asks a page's managers for
 * `read` or `edit`. Rows exist only for pages that exist and aren't deleted;
 * `access_requests_open` keeps at most one pending request per page and
 * requester. Deciding is a compare-and-set on `state = 'pending'`.
 */
import { type Actor, isModerator, newId, type PermissionTables, readableWhere } from "@awiki/core";
import { type Kysely, sql } from "kysely";
import type { AccessRequestsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

export type AccessRequestState = AccessRequestsTable["state"];
export const ACCESS_REQUEST_STATES: readonly AccessRequestState[] = [
  "pending",
  "approved",
  "rejected",
  "withdrawn",
];

/**
 * Stores a pending request, unless one is already pending for this page and
 * requester: then the first one (and its message) is kept. Returns the new
 * row, or null when nothing was stored.
 */
export async function createAccessRequest(
  ctx: Ctx,
  input: {
    pageId: string;
    requesterId: string;
    scope: AccessRequestsTable["scope"];
    message: string | null;
  },
): Promise<AccessRequestsTable | null> {
  const row: AccessRequestsTable = {
    id: newId("access_request"),
    page_id: input.pageId,
    requester_id: input.requesterId,
    scope: input.scope,
    message: input.message,
    state: "pending",
    decided_scope: null,
    decided_by: null,
    decided_at: null,
    created_at: ctx.now(),
  };
  // The conflict target names the partial unique index, predicate included, so
  // both engines infer `access_requests_open`; the predicate is a literal
  // because Postgres can't match an index predicate against a parameter.
  const r = await ctx.q
    .insertInto("access_requests")
    .values(row)
    .onConflict((oc) =>
      oc.columns(["page_id", "requester_id"]).where(sql<boolean>`state = 'pending'`).doNothing(),
    )
    .executeTakeFirst();
  return Number(r.numInsertedOrUpdatedRows ?? 0n) === 1 ? row : null;
}

/** How many requests on a page wait for a decision; for people who manage it. */
export async function countPendingRequests(ctx: Ctx, pageId: string): Promise<number> {
  const r = await ctx.q
    .selectFrom("access_requests")
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    .where("page_id", "=", pageId)
    .where("state", "=", "pending")
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

export function getAccessRequest(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("access_requests").selectAll().where("id", "=", id).executeTakeFirst();
}

/**
 * Decides a pending request. Null when it was no longer pending (someone
 * decided it first); the caller answers `409 access_request_decided`.
 */
export async function decideAccessRequest(
  ctx: Ctx,
  id: string,
  d: { state: "approved" | "rejected"; scope: AccessRequestsTable["scope"] | null; by: string },
): Promise<AccessRequestsTable | null> {
  const r = await ctx.q
    .updateTable("access_requests")
    .set({
      state: d.state,
      decided_scope: d.state === "approved" ? d.scope : null,
      decided_by: d.by,
      decided_at: ctx.now(),
    })
    .where("id", "=", id)
    .where("state", "=", "pending")
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) !== 1) return null;
  return (await getAccessRequest(ctx, id)) ?? null;
}

/**
 * Requests in `state` on pages `actor` might manage, newest first, after an
 * optional cursor; at most `limit` rows, for the caller to check one by one
 * with `manageDenial` (filtering before pagination, hard rule 6).
 *
 * The SQL only narrows: `readableWhere` (live pages the actor can read, in
 * the token's space) and the page owners, space admins and moderators who
 * could manage them. The predicate in core still decides each row.
 */
export function accessRequestCandidates(
  ctx: Ctx,
  actor: Actor,
  o: {
    state: AccessRequestState;
    pageId?: string;
    before?: { c: number; i: string };
    limit: number;
  },
) {
  if (actor.kind !== "user") return Promise.resolve([]);
  const uid = actor.userId;
  const pdb = ctx.q as unknown as Kysely<PermissionTables>;
  const pages = pdb
    .selectFrom("pages")
    .select("pages.id")
    .where((eb) => readableWhere(eb, actor))
    .where((eb) =>
      isModerator(actor)
        ? eb.lit(true)
        : eb.or([
            eb("pages.owner_id", "=", uid),
            eb.exists(
              eb
                .selectFrom("spaces")
                .select("spaces.id")
                .whereRef("spaces.id", "=", "pages.space_id")
                .where("spaces.kind", "=", "personal")
                .where("spaces.owner_id", "=", uid),
            ),
            eb.exists(
              eb
                .selectFrom("space_members")
                .select("space_members.user_id")
                .whereRef("space_members.space_id", "=", "pages.space_id")
                .where("space_members.user_id", "=", uid)
                .where("space_members.role", "=", "admin"),
            ),
          ]),
    );
  let q = ctx.q
    .selectFrom("access_requests")
    .selectAll()
    .where("state", "=", o.state)
    .where("page_id", "in", pages as never);
  if (o.pageId) q = q.where("page_id", "=", o.pageId);
  if (o.before) {
    const b = o.before;
    q = q.where((eb) =>
      eb.or([eb("created_at", "<", b.c), eb.and([eb("created_at", "=", b.c), eb("id", "<", b.i)])]),
    );
  }
  return q.orderBy("created_at", "desc").orderBy("id", "desc").limit(o.limit).execute();
}
