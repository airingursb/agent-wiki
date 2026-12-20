/**
 * Invites (D30): single-use sign-up links made by deployment admins. Only the
 * sha256 of the code is stored, like sessions and tokens.
 */
import { newId } from "@awiki/core";
import type { InvitesTable, UsersTable } from "../db/schema.js";
import type { Ctx } from "./context.js";
import { hashSecret, randomSecret } from "./secrets.js";

export const INVITE_CODE = /^[A-Za-z0-9_-]{43}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export type InviteState = "open" | "used" | "expired" | "revoked";

export function inviteState(row: InvitesTable, now: number): InviteState {
  if (row.used_at !== null) return "used";
  if (row.revoked_at !== null) return "revoked";
  return row.expires_at <= now ? "expired" : "open";
}

export async function createInvite(
  ctx: Ctx,
  input: { createdBy: string; role: UsersTable["role"]; days: number; note: string | null },
): Promise<{ invite: InvitesTable; code: string }> {
  const code = randomSecret();
  const now = ctx.now();
  const invite: InvitesTable = {
    id: newId("invite"),
    secret_hash: hashSecret(code),
    role: input.role,
    note: input.note,
    created_by: input.createdBy,
    created_at: now,
    expires_at: now + input.days * DAY_MS,
    used_by: null,
    used_at: null,
    revoked_at: null,
  };
  await ctx.q.insertInto("invites").values(invite).execute();
  return { invite, code };
}

/** Newest first, after an optional cursor. */
export function listInvites(ctx: Ctx, limit: number, after?: { c: number; i: string }) {
  let q = ctx.q.selectFrom("invites").selectAll();
  if (after) {
    q = q.where((eb) =>
      eb.or([
        eb("created_at", "<", after.c),
        eb.and([eb("created_at", "=", after.c), eb("id", ">", after.i)]),
      ]),
    );
  }
  return q
    .orderBy("created_at", "desc")
    .orderBy("id")
    .limit(limit + 1)
    .execute();
}

/** The invite for a code if it can still be used, else undefined (all failures look the same). */
export async function findOpenInvite(ctx: Ctx, code: string) {
  if (!INVITE_CODE.test(code)) return undefined;
  const row = await ctx.q
    .selectFrom("invites")
    .selectAll()
    .where("secret_hash", "=", hashSecret(code))
    .executeTakeFirst();
  return row && inviteState(row, ctx.now()) === "open" ? row : undefined;
}

/** Marks an open invite used. False when someone else used it first (or it closed meanwhile). */
export async function useInvite(ctx: Ctx, id: string, userId: string): Promise<boolean> {
  const now = ctx.now();
  const r = await ctx.q
    .updateTable("invites")
    .set({ used_by: userId, used_at: now })
    .where("id", "=", id)
    .where("used_at", "is", null)
    .where("revoked_at", "is", null)
    .where("expires_at", ">", now)
    .executeTakeFirst();
  return Number(r.numUpdatedRows) > 0;
}

/** Revokes an unused invite; false when there's no such invite. */
export async function revokeInvite(ctx: Ctx, id: string): Promise<boolean> {
  const row = await ctx.q
    .selectFrom("invites")
    .select("id")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row) return false;
  await ctx.q
    .updateTable("invites")
    .set({ revoked_at: ctx.now() })
    .where("id", "=", id)
    .where("used_at", "is", null)
    .where("revoked_at", "is", null)
    .execute();
  return true;
}
