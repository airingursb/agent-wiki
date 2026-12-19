/**
 * The SQL side of `permissions.ts` (D5):
 *
 * - `selectPageAccess`: the one query that builds `PageAccess` rows for an
 *   actor. Routes load pages through it, then call the predicates.
 * - `readableWhere`: a condition on `pages` equal to `canRead` (or, with
 *   `includeDeleted`, `canRead || canSeeInTrash`), for lists and search, which
 *   must filter before pagination.
 *
 * A property test runs both against the real migrations on SQLite and Postgres
 * and checks `readableWhere` against `canRead` over the loader's rows.
 *
 * Kysely is imported for types only, so `core` has no runtime database code.
 * Callers whose database type is larger pass `db as unknown as Kysely<PermissionTables>`.
 */
import type { Expression, ExpressionBuilder, Kysely, SqlBool } from "kysely";
import {
  type Actor,
  type GrantScope,
  hasScope,
  isModerator,
  type PageAccess,
  type SpaceRole,
  tokenSpace,
  type UserRole,
  type Visibility,
} from "./permissions.js";

/** The columns permission queries read. Matches `packages/server/migrations/0001_init.sql`. */
export interface PermissionTables {
  pages: {
    id: string;
    space_id: string;
    owner_id: string;
    visibility: string;
    link_edit: number;
    deleted_at: number | null;
  };
  spaces: { id: string; kind: string; owner_id: string };
  space_members: { space_id: string; user_id: string; role: string };
  grants: { page_id: string; user_id: string; scope: string };
}

type PagesEb = ExpressionBuilder<PermissionTables, "pages">;

const SIGNED_IN_READS_INTERNAL: Record<UserRole, boolean> = {
  admin: true,
  member: true,
  visitor: false,
};

/** True when `uid` owns the personal space the page is in: that makes them its admin (§12.3). */
function personalOwner(eb: PagesEb, uid: string): Expression<SqlBool> {
  return eb.exists(
    eb
      .selectFrom("spaces")
      .select("spaces.id")
      .whereRef("spaces.id", "=", "pages.space_id")
      .where("spaces.kind", "=", "personal")
      .where("spaces.owner_id", "=", uid),
  );
}

function memberRole(eb: PagesEb, uid: string) {
  return eb
    .selectFrom("space_members")
    .select("space_members.role")
    .whereRef("space_members.space_id", "=", "pages.space_id")
    .where("space_members.user_id", "=", uid);
}

/**
 * Selects the `pages` columns and the actor's space role and grant that
 * `PageAccess` needs. Add your own `where` (an id, a slug) and map each row
 * with `toPageAccess`.
 */
export function selectPageAccess(db: Kysely<PermissionTables>, actor: Actor) {
  const uid = actor.kind === "user" ? actor.userId : null;
  return db
    .selectFrom("pages")
    .select((eb) => [
      "pages.id",
      "pages.space_id",
      "pages.owner_id",
      "pages.visibility",
      "pages.link_edit",
      "pages.deleted_at",
      uid === null
        ? eb.lit(null).as("space_role")
        : eb
            .case()
            .when(personalOwner(eb, uid))
            .then("admin")
            .else(memberRole(eb, uid))
            .end()
            .as("space_role"),
      uid === null
        ? eb.lit(null).as("grant_scope")
        : eb
            .selectFrom("grants")
            .select("grants.scope")
            .whereRef("grants.page_id", "=", "pages.id")
            .where("grants.user_id", "=", uid)
            .as("grant_scope"),
    ]);
}

/** A row from `selectPageAccess`. */
export interface PageAccessRow {
  id: string;
  space_id: string;
  owner_id: string;
  visibility: string;
  link_edit: number | boolean;
  deleted_at: number | null;
  space_role: string | null;
  grant_scope: string | null;
}

export function toPageAccess(row: PageAccessRow): PageAccess {
  return {
    id: row.id,
    spaceId: row.space_id,
    ownerId: row.owner_id,
    visibility: row.visibility as Visibility,
    linkEdit: row.link_edit === 1 || row.link_edit === true,
    deleted: row.deleted_at !== null,
    spaceRole: (row.space_role as SpaceRole | null) ?? null,
    grant: (row.grant_scope as GrantScope | null) ?? null,
  };
}

export interface ReadableWhereOptions {
  /**
   * Also include deleted pages in the actor's trash (`canSeeInTrash`: pages
   * whose owner, space admin or moderator the actor is). Default false.
   */
  includeDeleted?: boolean;
}

/**
 * A condition on `pages` that holds exactly when `canRead(actor, page)` (plus
 * `canSeeInTrash` with `includeDeleted`). Use as
 * `db.selectFrom("pages").where((eb) => readableWhere(eb, actor))`.
 */
export function readableWhere(
  eb: PagesEb,
  actor: Actor,
  options: ReadableWhereOptions = {},
): Expression<SqlBool> {
  const never = eb.lit(false);
  if (!hasScope(actor, "read")) return never;
  const space = tokenSpace(actor);
  if (space === false) return never;

  const live: Expression<SqlBool>[] = [eb("pages.visibility", "=", "public")];
  if (actor.unlocked.length > 0) {
    live.push(
      eb.and([eb("pages.visibility", "=", "password"), eb("pages.id", "in", [...actor.unlocked])]),
    );
  }

  let managed: Expression<SqlBool> = never;
  if (actor.kind === "user") {
    const uid = actor.userId;
    managed = isModerator(actor)
      ? eb.lit(true)
      : eb.or([
          eb("pages.owner_id", "=", uid),
          personalOwner(eb, uid),
          eb.exists(memberRole(eb, uid).where("space_members.role", "=", "admin")),
        ]);
    live.push(
      managed,
      eb.exists(memberRole(eb, uid)),
      eb.exists(
        eb
          .selectFrom("grants")
          .select("grants.user_id")
          .whereRef("grants.page_id", "=", "pages.id")
          .where("grants.user_id", "=", uid),
      ),
    );
    if (SIGNED_IN_READS_INTERNAL[actor.role]) live.push(eb("pages.visibility", "=", "internal"));
  }

  const liveReadable = eb.and([eb("pages.deleted_at", "is", null), eb.or(live)]);
  const readable = options.includeDeleted
    ? eb.or([liveReadable, eb.and([eb("pages.deleted_at", "is not", null), managed])])
    : liveReadable;
  return space === null ? readable : eb.and([eb("pages.space_id", "=", space), readable]);
}
