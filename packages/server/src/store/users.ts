import { AwikiError, NAME_PATTERN, newId } from "@awiki/core";
import type { SpacesTable, UsersTable } from "../db/schema.js";
import { type Ctx, isUniqueViolation, slugTaken } from "./context.js";

export interface NewUser {
  handle: string;
  displayName: string;
  email?: string | null;
  passwordHash?: string | null;
  role?: UsersTable["role"];
}

export function checkName(kind: "handle" | "space name", name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new AwikiError("invalid_argument", `"${name}" is not a valid ${kind}.`, {
      hint: "Use 1–64 lower-case letters, digits and inner hyphens.",
      details: { field: kind === "handle" ? "handle" : "name", reason: "pattern" },
    });
  }
}

/**
 * Creates a user and their personal space, named with the handle (D2, I7).
 * Run inside a transaction: the space insert is what keeps handles and space
 * names in one namespace.
 */
export async function createUser(
  ctx: Ctx,
  input: NewUser,
): Promise<{ user: UsersTable; space: SpacesTable }> {
  checkName("handle", input.handle);
  const now = ctx.now();
  const user: UsersTable = {
    id: newId("user"),
    handle: input.handle,
    display_name: input.displayName,
    email: input.email ?? null,
    password_hash: input.passwordHash ?? null,
    role: input.role ?? "member",
    created_at: now,
    disabled_at: null,
    avatar_sha256: null,
    notifications_read_at: null,
  };
  const space: SpacesTable = {
    id: newId("space"),
    name: input.handle,
    title: input.displayName,
    kind: "personal",
    owner_id: user.id,
    default_visibility: "private",
    avatar_sha256: null,
    created_at: now,
  };
  // Check first: after a failed statement a Postgres transaction is aborted,
  // so a unique violation can't be followed by a lookup to explain it.
  const handleUsed =
    (await ctx.q
      .selectFrom("users")
      .select("id")
      .where("handle", "=", input.handle)
      .executeTakeFirst()) ??
    (await ctx.q
      .selectFrom("spaces")
      .select("id")
      .where("name", "=", input.handle)
      .executeTakeFirst());
  if (handleUsed) throw slugTaken("Handle", input.handle);
  if (input.email && (await getUserByEmail(ctx, input.email))) {
    throw new AwikiError("conflict", "That email is already in use.", {
      details: { reason: "slug_taken", field: "email" },
    });
  }
  try {
    await ctx.q.insertInto("users").values(user).execute();
    await ctx.q.insertInto("spaces").values(space).execute();
  } catch (err) {
    if (isUniqueViolation(err)) throw slugTaken("Handle", input.handle); // lost a race
    throw err;
  }
  return { user, space };
}

export function getUser(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("users").selectAll().where("id", "=", id).executeTakeFirst();
}

export function getUserByHandle(ctx: Ctx, handle: string) {
  return ctx.q.selectFrom("users").selectAll().where("handle", "=", handle).executeTakeFirst();
}

export function getUserByEmail(ctx: Ctx, email: string) {
  return ctx.q.selectFrom("users").selectAll().where("email", "=", email).executeTakeFirst();
}

/** A user id (`usr_…`) or handle. */
export function findUser(ctx: Ctx, ref: string) {
  return ref.startsWith("usr_") ? getUser(ctx, ref) : getUserByHandle(ctx, ref);
}

export async function setPasswordHash(ctx: Ctx, userId: string, hash: string): Promise<void> {
  await ctx.q.updateTable("users").set({ password_hash: hash }).where("id", "=", userId).execute();
}

/** The display name, and the personal space's title that mirrors it. */
export async function setDisplayName(ctx: Ctx, userId: string, name: string): Promise<void> {
  await ctx.q.updateTable("users").set({ display_name: name }).where("id", "=", userId).execute();
  await ctx.q
    .updateTable("spaces")
    .set({ title: name })
    .where("owner_id", "=", userId)
    .where("kind", "=", "personal")
    .execute();
}

export async function setAvatar(ctx: Ctx, userId: string, sha256: string | null): Promise<void> {
  await ctx.q
    .updateTable("users")
    .set({ avatar_sha256: sha256 })
    .where("id", "=", userId)
    .execute();
}
