import type { GrantsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

/** Grants on a page with the grantee's handle, for `awiki share` listings. */
export function listGrants(ctx: Ctx, pageId: string) {
  return ctx.q
    .selectFrom("grants")
    .innerJoin("users", "users.id", "grants.user_id")
    .select([
      "grants.page_id",
      "grants.user_id",
      "grants.scope",
      "grants.granted_by",
      "grants.created_at",
      "users.handle",
      "users.display_name",
    ])
    .where("grants.page_id", "=", pageId)
    .orderBy("users.handle")
    .execute();
}

/** Grants or changes a user's scope on a page (one row per page and user). */
export async function putGrant(
  ctx: Ctx,
  input: { pageId: string; userId: string; scope: GrantsTable["scope"]; grantedBy: string },
): Promise<GrantsTable> {
  const row: GrantsTable = {
    page_id: input.pageId,
    user_id: input.userId,
    scope: input.scope,
    granted_by: input.grantedBy,
    created_at: ctx.now(),
  };
  await ctx.q
    .insertInto("grants")
    .values(row)
    .onConflict((oc) =>
      oc
        .columns(["page_id", "user_id"])
        .doUpdateSet({ scope: row.scope, granted_by: row.granted_by, created_at: row.created_at }),
    )
    .execute();
  return row;
}

/** Returns false if there was nothing to revoke. */
export async function revokeGrant(ctx: Ctx, pageId: string, userId: string): Promise<boolean> {
  const res = await ctx.q
    .deleteFrom("grants")
    .where("page_id", "=", pageId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return Number(res.numDeletedRows) > 0;
}

/**
 * Creates a grant of `scope`, or raises `read` to `edit`; never lowers one
 * (share links and access requests, D38). One statement, so a `read` that races
 * an `edit` for the same person can't undo it. Returns whether anything changed.
 */
export async function raiseGrant(
  ctx: Ctx,
  input: { pageId: string; userId: string; scope: GrantsTable["scope"]; grantedBy: string },
): Promise<boolean> {
  const row: GrantsTable = {
    page_id: input.pageId,
    user_id: input.userId,
    scope: input.scope,
    granted_by: input.grantedBy,
    created_at: ctx.now(),
  };
  const res = await ctx.q
    .insertInto("grants")
    .values(row)
    .onConflict((oc) =>
      oc
        .columns(["page_id", "user_id"])
        .doUpdateSet({ scope: row.scope, granted_by: row.granted_by, created_at: row.created_at })
        .where("grants.scope", "=", "read")
        .where("excluded.scope" as "grants.scope", "=", "edit"),
    )
    .executeTakeFirst();
  return Number(res.numInsertedOrUpdatedRows ?? 0n) > 0;
}
