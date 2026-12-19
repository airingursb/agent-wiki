import { AwikiError, newId, TOKEN_SCOPES, type TokenScope } from "@awiki/core";
import type { TokensTable } from "../db/schema.js";
import { type Ctx, json } from "./context.js";
import { hashSecret, newTokenSecret, TOKEN_SECRET } from "./secrets.js";

/** Token as listed to its owner: never the hash. */
export type TokenInfo = Omit<TokensTable, "secret_hash" | "scopes"> & { scopes: TokenScope[] };

export function toTokenInfo(row: TokensTable): TokenInfo {
  const { secret_hash: _hash, scopes, ...rest } = row;
  return { ...rest, scopes: json.parse<TokenScope[]>(scopes) };
}

export function checkScopes(scopes: readonly string[]): TokenScope[] {
  const bad = scopes.filter((s) => !(TOKEN_SCOPES as readonly string[]).includes(s));
  if (bad.length > 0 || scopes.length === 0) {
    throw new AwikiError(
      "invalid_argument",
      `Unknown or missing token scopes: ${bad.join(", ") || "(none)"}.`,
      {
        hint: `Scopes are ${TOKEN_SCOPES.join(", ")}.`,
        details: { field: "scopes", reason: "unknown" },
      },
    );
  }
  return [...new Set(scopes)] as TokenScope[];
}

/** Creates a token. The plaintext `secret` is returned once and never stored. */
export async function createToken(
  ctx: Ctx,
  input: {
    userId: string;
    name: string;
    scopes: readonly string[];
    spaceId?: string | null;
    expiresAt?: number | null;
  },
): Promise<{ token: TokenInfo; secret: string }> {
  const scopes = checkScopes(input.scopes);
  const secret = newTokenSecret();
  const row: TokensTable = {
    id: newId("token"),
    user_id: input.userId,
    name: input.name,
    secret_hash: hashSecret(secret),
    scopes: json.stringify(scopes),
    space_id: input.spaceId ?? null,
    created_at: ctx.now(),
    expires_at: input.expiresAt ?? null,
    last_used_at: null,
    revoked_at: null,
  };
  await ctx.q.insertInto("tokens").values(row).execute();
  return { token: toTokenInfo(row), secret };
}

export type TokenProblem = "invalid" | "expired" | "revoked";

/** Looks a bearer secret up. Returns the token or why it can't be used (`unauthenticated` details). */
export async function authenticateToken(
  ctx: Ctx,
  secret: string,
): Promise<{ token: TokensTable } | { problem: TokenProblem }> {
  if (!TOKEN_SECRET.test(secret)) return { problem: "invalid" };
  const row = await ctx.q
    .selectFrom("tokens")
    .selectAll()
    .where("secret_hash", "=", hashSecret(secret))
    .executeTakeFirst();
  if (!row) return { problem: "invalid" };
  if (row.revoked_at !== null) return { problem: "revoked" };
  if (row.expires_at !== null && row.expires_at <= ctx.now()) return { problem: "expired" };
  return { token: row };
}

/** Records use, at most once a minute per token (§12.6). */
export async function touchToken(ctx: Ctx, id: string): Promise<void> {
  const now = ctx.now();
  await ctx.q
    .updateTable("tokens")
    .set({ last_used_at: now })
    .where("id", "=", id)
    .where((eb) => eb.or([eb("last_used_at", "is", null), eb("last_used_at", "<", now - 60_000)]))
    .execute();
}

export async function listTokens(ctx: Ctx, userId: string): Promise<TokenInfo[]> {
  const rows = await ctx.q
    .selectFrom("tokens")
    .selectAll()
    .where("user_id", "=", userId)
    .orderBy("created_at", "desc")
    .orderBy("id")
    .execute();
  return rows.map(toTokenInfo);
}

/** Revokes one of the user's tokens. Returns false when it isn't theirs or doesn't exist. */
export async function revokeToken(ctx: Ctx, userId: string, id: string): Promise<boolean> {
  const res = await ctx.q
    .updateTable("tokens")
    .set({ revoked_at: ctx.now() })
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) > 0) return true;
  const exists = await ctx.q
    .selectFrom("tokens")
    .select("id")
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return exists !== undefined; // already revoked: idempotent
}
