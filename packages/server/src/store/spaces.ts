import { AwikiError, newId, type SpaceRole } from "@awiki/core";
import type { SpaceMembersTable, SpacesTable } from "../db/schema.js";
import { type Ctx, isUniqueViolation, slugTaken } from "./context.js";
import { checkName } from "./users.js";

export function getSpace(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("spaces").selectAll().where("id", "=", id).executeTakeFirst();
}

export function getSpaceByName(ctx: Ctx, name: string) {
  return ctx.q.selectFrom("spaces").selectAll().where("name", "=", name).executeTakeFirst();
}

export function getPersonalSpace(ctx: Ctx, userId: string) {
  return ctx.q
    .selectFrom("spaces")
    .selectAll()
    .where("owner_id", "=", userId)
    .where("kind", "=", "personal")
    .executeTakeFirst();
}

/** Creates a team space; its creator becomes its first admin member. Run in a transaction. */
export async function createTeamSpace(
  ctx: Ctx,
  input: {
    name: string;
    title: string;
    ownerId: string;
    defaultVisibility?: SpacesTable["default_visibility"];
  },
): Promise<SpacesTable> {
  checkName("space name", input.name);
  const now = ctx.now();
  const space: SpacesTable = {
    id: newId("space"),
    name: input.name,
    title: input.title,
    kind: "team",
    owner_id: input.ownerId,
    default_visibility: input.defaultVisibility ?? "private",
    avatar_sha256: null,
    created_at: now,
  };
  try {
    await ctx.q.insertInto("spaces").values(space).execute();
  } catch (err) {
    if (isUniqueViolation(err)) throw slugTaken("Space name", input.name);
    throw err;
  }
  await ctx.q
    .insertInto("space_members")
    .values({
      space_id: space.id,
      user_id: input.ownerId,
      role: "admin",
      added_by: input.ownerId,
      added_at: now,
    })
    .execute();
  return space;
}

/**
 * The actor's role in a space: the owner of a personal space is its admin
 * (§12.3, same rule as `selectPageAccess`); otherwise the member row's role.
 */
export async function spaceRole(
  ctx: Ctx,
  space: SpacesTable,
  userId: string | null,
): Promise<SpaceRole | null> {
  if (userId === null) return null;
  if (space.kind === "personal") return space.owner_id === userId ? "admin" : null;
  const m = await ctx.q
    .selectFrom("space_members")
    .select("role")
    .where("space_id", "=", space.id)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return m?.role ?? null;
}

/** Spaces the user owns or belongs to. */
export function listSpacesForUser(ctx: Ctx, userId: string) {
  return ctx.q
    .selectFrom("spaces")
    .selectAll()
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "personal"), eb("owner_id", "=", userId)]),
        eb.exists(
          eb
            .selectFrom("space_members")
            .select("space_members.user_id")
            .whereRef("space_members.space_id", "=", "spaces.id")
            .where("space_members.user_id", "=", userId),
        ),
      ]),
    )
    .orderBy("name")
    .execute();
}

export function listMembers(ctx: Ctx, spaceId: string) {
  return ctx.q
    .selectFrom("space_members")
    .innerJoin("users", "users.id", "space_members.user_id")
    .select([
      "space_members.space_id",
      "space_members.user_id",
      "space_members.role",
      "space_members.added_by",
      "space_members.added_at",
      "users.handle",
      "users.display_name",
    ])
    .where("space_members.space_id", "=", spaceId)
    .orderBy("users.handle")
    .execute();
}

function personalSpaceHasNoMembers(space: SpacesTable): void {
  if (space.kind === "personal") {
    throw new AwikiError("invalid_argument", "Personal spaces have no members.", {
      hint: "Share pages from a personal space with grants, or create a team space.",
      details: { field: "space", reason: "personal" },
    });
  }
}

/** Adds or changes a member. Run in a transaction. */
export async function putMember(
  ctx: Ctx,
  space: SpacesTable,
  input: { userId: string; role: SpaceMembersTable["role"]; addedBy: string },
): Promise<SpaceMembersTable> {
  personalSpaceHasNoMembers(space);
  await lockMembership(ctx, space.id);
  const current = await ctx.q
    .selectFrom("space_members")
    .selectAll()
    .where("space_id", "=", space.id)
    .where("user_id", "=", input.userId)
    .executeTakeFirst();
  if (current) {
    if (current.role === "admin" && input.role !== "admin") await assertNotLastAdmin(ctx, space.id);
    await ctx.q
      .updateTable("space_members")
      .set({ role: input.role })
      .where("space_id", "=", space.id)
      .where("user_id", "=", input.userId)
      .execute();
    return { ...current, role: input.role };
  }
  const row: SpaceMembersTable = {
    space_id: space.id,
    user_id: input.userId,
    role: input.role,
    added_by: input.addedBy,
    added_at: ctx.now(),
  };
  await ctx.q.insertInto("space_members").values(row).execute();
  return row;
}

/** Removes a member; refuses to remove the last admin. Run in a transaction. Returns false if absent. */
export async function removeMember(ctx: Ctx, space: SpacesTable, userId: string): Promise<boolean> {
  personalSpaceHasNoMembers(space);
  await lockMembership(ctx, space.id);
  const current = await ctx.q
    .selectFrom("space_members")
    .select("role")
    .where("space_id", "=", space.id)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!current) return false;
  if (current.role === "admin") await assertNotLastAdmin(ctx, space.id);
  await ctx.q
    .deleteFrom("space_members")
    .where("space_id", "=", space.id)
    .where("user_id", "=", userId)
    .execute();
  return true;
}

/**
 * Serialises membership changes per space on Postgres: under READ COMMITTED,
 * two transactions demoting or removing different admins could otherwise both
 * count two admins and both commit. Each count runs after the lock, so it sees
 * the other's committed change. SQLite transactions already run one at a time.
 */
async function lockMembership(ctx: Ctx, spaceId: string): Promise<void> {
  if (ctx.dialect !== "pg") return;
  await ctx.q.selectFrom("spaces").select("id").where("id", "=", spaceId).forUpdate().execute();
}

async function assertNotLastAdmin(ctx: Ctx, spaceId: string): Promise<void> {
  const { n } = await ctx.q
    .selectFrom("space_members")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("space_id", "=", spaceId)
    .where("role", "=", "admin")
    .executeTakeFirstOrThrow();
  if (Number(n) <= 1) {
    throw new AwikiError("conflict", "A team space needs at least one admin.", {
      hint: "Make another member an admin first.",
      details: { reason: "last_admin" },
    });
  }
}

/** Every space, for deployment admins (`GET /spaces`). */
export function listAllSpaces(ctx: Ctx) {
  return ctx.q.selectFrom("spaces").selectAll().orderBy("name").execute();
}

/** Changes a space's title or default visibility (D35). */
export async function updateSpace(
  ctx: Ctx,
  spaceId: string,
  change: { title?: string; default_visibility?: SpacesTable["default_visibility"] },
): Promise<void> {
  if (Object.keys(change).length === 0) return;
  await ctx.q.updateTable("spaces").set(change).where("id", "=", spaceId).execute();
}

/** A team space's picture, or null for none (D35). */
export async function setSpaceAvatar(
  ctx: Ctx,
  spaceId: string,
  sha256: string | null,
): Promise<void> {
  await ctx.q
    .updateTable("spaces")
    .set({ avatar_sha256: sha256 })
    .where("id", "=", spaceId)
    .execute();
}
