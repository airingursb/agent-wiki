/**
 * The one place access is decided (AGENTS.md hard rule 6, design §12.4).
 *
 * Two forms of the same rule:
 * - `canRead` / `canEdit` / `canManage` / `canCreateIn`: pure predicates over
 *   plain data, for single-page decisions.
 * - `readableWhere`: a Kysely condition on `pages` equal to `canRead`, for lists
 *   and search, which must filter before pagination. A property test proves the
 *   two agree (D5). Never write permission SQL anywhere else.
 *
 * Kysely is imported for types only, so `core` has no runtime database code.
 */
import type { Expression, ExpressionBuilder, SqlBool } from "kysely";

export const VISIBILITIES = ["private", "password", "internal", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const USER_ROLES = ["admin", "member", "visitor"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const SPACE_ROLES = ["viewer", "editor", "admin"] as const;
export type SpaceRole = (typeof SPACE_ROLES)[number];

export const GRANT_SCOPES = ["read", "edit"] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

/** API token scopes (§12.6). Scopes narrow what the token's user could do; they never widen it. */
export const TOKEN_SCOPES = ["read", "write", "comment", "share", "tokens", "admin"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export interface ActorToken {
  id: string;
  scopes: readonly TokenScope[];
  /** When set, the token acts only on pages in this space (`sp_…`). */
  spaceId: string | null;
}

/** Who is asking (§12.1). `unlocked` lists page ids whose password the actor entered. */
export type Actor =
  | { kind: "anonymous"; unlocked: readonly string[] }
  | {
      kind: "user";
      userId: string;
      role: UserRole;
      /** Null for browser sessions, which carry every scope. */
      token: ActorToken | null;
      unlocked: readonly string[];
    };

/** Everything the predicates need to know about one page, from the actor's point of view. */
export interface PageAccess {
  id: string;
  spaceId: string;
  ownerId: string;
  visibility: Visibility;
  linkEdit: boolean;
  deleted: boolean;
  /** The actor's role in the page's space, or null. Always null for anonymous actors. */
  spaceRole: SpaceRole | null;
  /** The actor's grant on this page, or null. Always null for anonymous actors. */
  grant: GrantScope | null;
}

/**
 * What a manager is about to do. `settings` (rename, move, delete, restore,
 * display) needs the `write` token scope; `share` (visibility, password,
 * link_edit, grants) needs the `share` scope.
 */
export type ManageAction = "settings" | "share";

const SIGNED_IN_READS_INTERNAL: Record<UserRole, boolean> = {
  admin: true,
  member: true,
  visitor: false, // D8: visitors are not "internal"
};

function hasScope(actor: Actor, scope: TokenScope): boolean {
  if (actor.kind === "anonymous") return true; // anonymous actors have no token to narrow
  return actor.token === null || actor.token.scopes.includes(scope);
}

/** A space-restricted token sees nothing outside its space, not even public pages. */
function inTokenSpace(actor: Actor, spaceId: string): boolean {
  if (actor.kind === "anonymous" || actor.token === null) return true;
  return actor.token.spaceId === null || actor.token.spaceId === spaceId;
}

/** Deployment admins moderate every page; through a token only with the `admin` scope. */
function isModerator(actor: Actor): boolean {
  return actor.kind === "user" && actor.role === "admin" && hasScope(actor, "admin");
}

// Base rules: what the user may do, before token scopes and deletion. ----------

function baseManage(actor: Actor, page: PageAccess): boolean {
  if (actor.kind === "anonymous") return false;
  return actor.userId === page.ownerId || isModerator(actor) || page.spaceRole === "admin";
}

function baseRead(actor: Actor, page: PageAccess): boolean {
  if (page.visibility === "public") return true;
  if (page.visibility === "password" && actor.unlocked.includes(page.id)) return true;
  if (actor.kind === "anonymous") return false;
  if (baseManage(actor, page)) return true;
  if (page.spaceRole !== null || page.grant !== null) return true;
  return page.visibility === "internal" && SIGNED_IN_READS_INTERNAL[actor.role];
}

function baseEdit(actor: Actor, page: PageAccess): boolean {
  if (actor.kind === "anonymous") return false;
  if (baseManage(actor, page)) return true;
  if (page.spaceRole === "editor" || page.grant === "edit") return true;
  // link_edit (§12.2): only for internal and public pages, only for signed-in
  // members and admins who can read.
  return (
    page.linkEdit &&
    (page.visibility === "internal" || page.visibility === "public") &&
    actor.role !== "visitor" &&
    baseRead(actor, page)
  );
}

// Public predicates. -----------------------------------------------------------

/** Manage: settings, sharing, delete and restore (§12.4). */
export function canManage(
  actor: Actor,
  page: PageAccess,
  action: ManageAction = "settings",
): boolean {
  if (!inTokenSpace(actor, page.spaceId)) return false;
  if (!hasScope(actor, action === "share" ? "share" : "write")) return false;
  return baseManage(actor, page);
}

/** Edit: publish new versions, change display settings. Deleted pages: managers only. */
export function canEdit(actor: Actor, page: PageAccess): boolean {
  if (!inTokenSpace(actor, page.spaceId) || !hasScope(actor, "write")) return false;
  if (page.deleted) return baseManage(actor, page);
  return baseEdit(actor, page);
}

/** Read: metadata, content, renditions, versions. Deleted pages: managers only (§12.9). */
export function canRead(actor: Actor, page: PageAccess): boolean {
  if (!inTokenSpace(actor, page.spaceId) || !hasScope(actor, "read")) return false;
  if (page.deleted) return baseManage(actor, page);
  return baseRead(actor, page);
}

export interface SpaceAccess {
  id: string;
  kind: "personal" | "team";
  ownerId: string;
  /** The actor's role in this space, or null. */
  role: SpaceRole | null;
}

/** Create pages in a space: one's own personal space, or a space where one is editor or admin. */
export function canCreateIn(actor: Actor, space: SpaceAccess): boolean {
  if (actor.kind === "anonymous") return false;
  if (!inTokenSpace(actor, space.id) || !hasScope(actor, "write")) return false;
  if (space.kind === "personal") return space.ownerId === actor.userId;
  return space.role === "editor" || space.role === "admin";
}

// SQL form. --------------------------------------------------------------------

/** The columns `readableWhere` reads. Matches `packages/server/migrations/0001_init.sql`. */
export interface PermissionTables {
  pages: {
    id: string;
    space_id: string;
    owner_id: string;
    visibility: string;
    deleted_at: number | null;
  };
  space_members: { space_id: string; user_id: string; role: string };
  grants: { page_id: string; user_id: string; scope: string };
}

export interface ReadableWhereOptions {
  /**
   * Include soft-deleted pages the actor can manage (a trash view). Default
   * false: lists show live pages only, i.e. `canRead(actor, page) && !page.deleted`.
   */
  includeDeleted?: boolean;
}

/**
 * A condition on `pages` that holds exactly for the pages `canRead` allows
 * (minus deleted pages unless `includeDeleted`). Use as
 * `db.selectFrom("pages").where((eb) => readableWhere(eb, actor))`.
 */
export function readableWhere(
  eb: ExpressionBuilder<PermissionTables, "pages">,
  actor: Actor,
  options: ReadableWhereOptions = {},
): Expression<SqlBool> {
  const never = eb.lit(false);
  if (!hasScope(actor, "read")) return never;

  const scope: Expression<SqlBool>[] = [];
  if (actor.kind === "user" && actor.token?.spaceId) {
    scope.push(eb("pages.space_id", "=", actor.token.spaceId));
  }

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
          eb.exists(
            eb
              .selectFrom("space_members")
              .select("space_members.user_id")
              .whereRef("space_members.space_id", "=", "pages.space_id")
              .where("space_members.user_id", "=", uid)
              .where("space_members.role", "=", "admin"),
          ),
        ]);
    live.push(
      managed,
      eb.exists(
        eb
          .selectFrom("space_members")
          .select("space_members.user_id")
          .whereRef("space_members.space_id", "=", "pages.space_id")
          .where("space_members.user_id", "=", uid),
      ),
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
  return scope.length > 0 ? eb.and([...scope, readable]) : readable;
}
