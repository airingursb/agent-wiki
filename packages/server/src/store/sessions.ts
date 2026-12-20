import { newId } from "@awiki/core";
import type { SessionsTable, UsersTable } from "../db/schema.js";
import type { Ctx } from "./context.js";
import { hashSecret, randomSecret } from "./secrets.js";

/** 30-day sliding expiry (§12.7). */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Extend at most once an hour, so reads don't write on every request. */
const SLIDE_EVERY_MS = 60 * 60 * 1000;

/** Creates a session. The plaintext secret goes in the cookie and is never stored. */
export async function createSession(
  ctx: Ctx,
  userId: string,
  userAgent: string | null,
): Promise<{ session: SessionsTable; secret: string }> {
  const secret = randomSecret();
  const now = ctx.now();
  const session: SessionsTable = {
    id: newId("session"),
    user_id: userId,
    secret_hash: hashSecret(secret),
    created_at: now,
    expires_at: now + SESSION_TTL_MS,
    user_agent: userAgent?.slice(0, 500) ?? null,
    last_seen_at: null,
  };
  await ctx.q.insertInto("sessions").values(session).execute();
  return { session, secret };
}

/**
 * The live session for a cookie value and its enabled user. Slides the expiry
 * (at most hourly); `renewed` tells the caller to re-send the cookie, whose
 * Max-Age would otherwise still count from sign-in.
 */
export async function lookupSession(
  ctx: Ctx,
  secret: string,
): Promise<{ session: SessionsTable; user: UsersTable; renewed: boolean } | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  const now = ctx.now();
  const session = await ctx.q
    .selectFrom("sessions")
    .selectAll()
    .where("secret_hash", "=", hashSecret(secret))
    .where("expires_at", ">", now)
    .executeTakeFirst();
  if (!session) return null;
  const user = await ctx.q
    .selectFrom("users")
    .selectAll()
    .where("id", "=", session.user_id)
    .where("disabled_at", "is", null)
    .executeTakeFirst();
  if (!user) return null;
  let renewed = false;
  if (session.expires_at - now < SESSION_TTL_MS - SLIDE_EVERY_MS) {
    session.expires_at = now + SESSION_TTL_MS;
    renewed = true;
    await ctx.q
      .updateTable("sessions")
      .set({ expires_at: session.expires_at })
      .where("id", "=", session.id)
      .execute();
  }
  return { session, user, renewed };
}

export async function deleteSession(ctx: Ctx, id: string): Promise<void> {
  await ctx.q.deleteFrom("sessions").where("id", "=", id).execute();
}
