/**
 * The one place access is decided (AGENTS.md hard rule 6, design §12.4, §12.9).
 *
 * - `readDenial` / `editDenial` / `manageDenial`: why an actor may not do
 *   something, as the response §12.9 prescribes (404, 410, 403 with `need`),
 *   or null when allowed. Routes map a denial straight to an error.
 * - `canRead` / `canEdit` / `canManage`: the same decisions as booleans.
 * - `commentDenial` / `canComment`: commenting, replying and reacting (§11.1).
 * - `canCreateIn`: creating pages in a space.
 * - `handoffDenial` / `handoffClaimDenial`: handing a thread to an agent, and
 *   claiming or updating that handoff (§11.5). Its states and timing are in
 *   `handoffs.ts`.
 * - The SQL form for lists and search, and the loader that builds `PageAccess`
 *   rows, live in `permissions-sql.ts`; a property test proves they agree with
 *   these functions (D5). Never write permission logic anywhere else.
 */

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
  /**
   * When set, the token acts only on pages in this space (`sp_…`). Any value
   * other than null or a non-empty string fails closed: the token sees nothing.
   */
  spaceId: string | null;
}

/**
 * Who is asking (§12.1).
 *
 * `unlocked` lists page ids whose password the actor entered. The server
 * builds it from unlock cookies/records that carry a fingerprint of the
 * page's `password_hash`, and drops any whose fingerprint no longer matches,
 * so changing a page's password (or its visibility) revokes earlier unlocks.
 */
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
  /**
   * The actor's role in the page's space, or null; always null for anonymous
   * actors. The owner of a personal space is its `admin` (§12.3) without a
   * `space_members` row. Build this with `selectPageAccess` (permissions-sql.ts).
   */
  spaceRole: SpaceRole | null;
  /** The actor's grant on this page, or null. Always null for anonymous actors. */
  grant: GrantScope | null;
}

/**
 * What a manager is about to do. `settings` (rename, move, delete, restore,
 * display) needs the `write` token scope; `share` (visibility, password,
 * link_edit, grants) needs the `share` scope. Both also need `read`.
 */
export type ManageAction = "settings" | "share";

/** Why access was refused, shaped like the error it becomes (§12.9, docs/errors.md). */
export type Denial =
  | { code: "not_found" }
  | { code: "gone" }
  | {
      code: "forbidden";
      /** What is missing: a permission, or (with reason "scope") the token scope to add. */
      need: "read" | "edit" | "manage" | "handoff" | TokenScope;
      reason?: "password_required" | "scope" | "comments_off" | "not_target";
    };

const NOT_FOUND: Denial = { code: "not_found" };
const GONE: Denial = { code: "gone" };

const SIGNED_IN_READS_INTERNAL: Record<UserRole, boolean> = {
  admin: true,
  member: true,
  visitor: false, // D8: visitors are not "internal"
};

/** Exported for permissions-sql.ts only. */
export function hasScope(actor: Actor, scope: TokenScope): boolean {
  if (actor.kind === "anonymous") return true; // anonymous actors have no token to narrow
  return actor.token === null || actor.token.scopes.includes(scope);
}

/**
 * The space a token is restricted to: null when unrestricted, a space id, or
 * false when the restriction is malformed (fail closed: sees nothing).
 * Exported for permissions-sql.ts only.
 */
export function tokenSpace(actor: Actor): string | null | false {
  if (actor.kind === "anonymous" || actor.token === null) return null;
  const s: unknown = actor.token.spaceId;
  if (s === null) return null;
  return typeof s === "string" && s !== "" ? s : false;
}

function inTokenSpace(actor: Actor, spaceId: string): boolean {
  const s = tokenSpace(actor);
  return s === null || s === spaceId;
}

/** Deployment admins moderate every page; through a token only with the `admin` scope. */
export function isModerator(actor: Actor): boolean {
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

function missingScope(scope: TokenScope): Denial {
  return { code: "forbidden", need: scope, reason: "scope" };
}

// Denials. ------------------------------------------------------------------------

/**
 * Why `actor` may not read `page`, or null. Order (§12.9): a token for another
 * space sees nothing; a deleted page is `gone` to those who could manage it and
 * `not_found` to everyone else; a readable page may still lack the token scope;
 * a locked password page asks for the password; anything else is `not_found`,
 * which never confirms that the page exists.
 */
export function readDenial(actor: Actor, page: PageAccess): Denial | null {
  if (!inTokenSpace(actor, page.spaceId)) return NOT_FOUND;
  if (page.deleted) return baseManage(actor, page) ? GONE : NOT_FOUND;
  if (baseRead(actor, page)) return hasScope(actor, "read") ? null : missingScope("read");
  if (page.visibility === "password") {
    // Unlocking can only help if the token may read at all.
    return hasScope(actor, "read")
      ? { code: "forbidden", need: "read", reason: "password_required" }
      : missingScope("read");
  }
  return NOT_FOUND;
}

/** Why `actor` may not edit `page` (publish a version, change display), or null. */
export function editDenial(actor: Actor, page: PageAccess): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (!baseEdit(actor, page)) return { code: "forbidden", need: "edit" };
  if (!hasScope(actor, "write")) return missingScope("write");
  return null;
}

export interface ManageOptions {
  /** Allow the action on a deleted page (restore, purge). Otherwise deleted pages are `gone`. */
  allowDeleted?: boolean;
}

/** Why `actor` may not manage `page`, or null. */
export function manageDenial(
  actor: Actor,
  page: PageAccess,
  action: ManageAction = "settings",
  options: ManageOptions = {},
): Denial | null {
  if (!inTokenSpace(actor, page.spaceId)) return NOT_FOUND;
  if (page.deleted) {
    if (!baseManage(actor, page)) return NOT_FOUND;
    if (!options.allowDeleted) return GONE;
  } else {
    const read = readDenial(actor, page);
    if (read) return read;
    if (!baseManage(actor, page)) return { code: "forbidden", need: "manage" };
  }
  if (!hasScope(actor, "read")) return missingScope("read");
  const scope = action === "share" ? "share" : "write";
  if (!hasScope(actor, scope)) return missingScope(scope);
  return null;
}

/** The page's `display.comments` setting (§8.5). */
export type CommentsMode = "on" | "readonly" | "off";

/**
 * Why `actor` may not comment on `page` (new thread, reply, reaction), or null
 * (§12.4: canRead, a signed-in user, comments "on"). Anyone who can read sees
 * why: signing in (`need: "comment"`), comments turned off for the page
 * (`reason: "comments_off"`), or the token's `comment` scope.
 */
export function commentDenial(
  actor: Actor,
  page: PageAccess,
  comments: CommentsMode,
): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (actor.kind === "anonymous") return { code: "forbidden", need: "comment" };
  if (comments !== "on") return { code: "forbidden", need: "comment", reason: "comments_off" };
  if (!hasScope(actor, "comment")) return missingScope("comment");
  return null;
}

// Predicates. ---------------------------------------------------------------------

/** Comment, reply, react. Resolving and moderating use canEdit / canManage (§11.1). */
export function canComment(actor: Actor, page: PageAccess, comments: CommentsMode): boolean {
  return commentDenial(actor, page, comments) === null;
}

/** Read: metadata, content, renditions, versions. Never true for deleted pages. */
export function canRead(actor: Actor, page: PageAccess): boolean {
  return readDenial(actor, page) === null;
}

/** Edit: publish new versions, change display settings. Never true for deleted pages. */
export function canEdit(actor: Actor, page: PageAccess): boolean {
  return editDenial(actor, page) === null;
}

/** Manage: settings, sharing, delete; with `allowDeleted`, restore. */
export function canManage(
  actor: Actor,
  page: PageAccess,
  action: ManageAction = "settings",
  options: ManageOptions = {},
): boolean {
  return manageDenial(actor, page, action, options) === null;
}

/**
 * A deleted page shown in the actor's trash (`readableWhere` with
 * `includeDeleted`): the actor could manage it, and the token may read.
 */
export function canSeeInTrash(actor: Actor, page: PageAccess): boolean {
  return (
    page.deleted &&
    inTokenSpace(actor, page.spaceId) &&
    hasScope(actor, "read") &&
    baseManage(actor, page)
  );
}

/**
 * Why `actor` may not hand a thread on `page` to its author's agent (§11.5), or
 * null. Page editors only, so readers cannot drive someone's agent. Tokens need
 * the `comment` scope, not `write`: a handoff adds to the conversation and
 * leaves the page alone (D36).
 */
export function handoffDenial(actor: Actor, page: PageAccess): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (!baseEdit(actor, page)) return { code: "forbidden", need: "edit" };
  if (!hasScope(actor, "comment")) return missingScope("comment");
  return null;
}

/**
 * Why `actor` may not claim, or report progress on, a handoff for `page` that
 * targets `targetUserId` (§11.5, D21, D36), or null. Only the target user, while
 * they can still read the page; tokens need the `comment` scope. Which session
 * claims first and who holds a claim are state rules in `handoffs.ts`.
 */
export function handoffClaimDenial(
  actor: Actor,
  page: PageAccess,
  targetUserId: string,
): Denial | null {
  const read = readDenial(actor, page);
  if (read) return read;
  if (actor.kind === "anonymous" || actor.userId !== targetUserId) {
    return { code: "forbidden", need: "handoff", reason: "not_target" };
  }
  if (!hasScope(actor, "comment")) return missingScope("comment");
  return null;
}

export function canHandOff(actor: Actor, page: PageAccess): boolean {
  return handoffDenial(actor, page) === null;
}

export function canClaimHandoff(actor: Actor, page: PageAccess, targetUserId: string): boolean {
  return handoffClaimDenial(actor, page, targetUserId) === null;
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
  if (!inTokenSpace(actor, space.id)) return false;
  if (!hasScope(actor, "read") || !hasScope(actor, "write")) return false;
  if (space.kind === "personal") return space.ownerId === actor.userId;
  return space.role === "editor" || space.role === "admin";
}

// Sharing: share links and access requests (§12.5, §12.10, D38). ----------------
// Creating, listing and revoking share links, and deciding access requests, are
// `canManage(actor, page, "share")`. The two predicates below cover the other side.

/**
 * What a user already has on a page, before token scopes. Null for deleted
 * pages and anonymous actors. An unlocked password doesn't count: it lapses
 * after a day (§12.2), and a grant made for this user would outlast it.
 */
export type AccessLevel = "manage" | "edit" | "read" | null;

export function accessLevel(actor: Actor, page: PageAccess): AccessLevel {
  if (actor.kind === "anonymous" || page.deleted) return null;
  if (baseManage(actor, page)) return "manage";
  if (baseEdit(actor, page)) return "edit";
  if (baseRead({ ...actor, unlocked: [] }, page)) return "read";
  return null;
}

/** Whether `level` already gives what a `scope` grant would. A grant never lowers access. */
export function coversScope(level: AccessLevel, scope: GrantScope): boolean {
  if (level === "manage" || level === "edit") return true;
  return level === "read" && scope === "read";
}

/**
 * Who may send an access request (§12.10): a signed-in user, through a session
 * or a token with the `read` scope. It takes no page, because the answer to a
 * request must not depend on whether the page exists or is readable (D38).
 */
export function canRequestAccess(actor: Actor): boolean {
  return actor.kind === "user" && hasScope(actor, "read");
}

/**
 * Why `actor` may not redeem a share link to `page`, or null (D38). Any
 * signed-in user may, visitors included, through a session or a token with
 * `read` that isn't restricted to another space. A deleted page, or one
 * outside the token's space, is `not_found`, the same answer as a dead link.
 */
export function redeemDenial(actor: Actor, page: PageAccess): Denial | null {
  if (actor.kind === "anonymous") return NOT_FOUND;
  if (!inTokenSpace(actor, page.spaceId) || page.deleted) return NOT_FOUND;
  if (!hasScope(actor, "read")) return missingScope("read");
  return null;
}

export function canRedeem(actor: Actor, page: PageAccess): boolean {
  return redeemDenial(actor, page) === null;
}
