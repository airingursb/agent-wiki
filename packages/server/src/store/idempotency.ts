import { AwikiError } from "@awiki/core";
import type { IdempotencyKeysTable } from "../db/schema.js";
import { type Ctx, json } from "./context.js";

/** Keys are kept 7 days (D4). */
export const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredResponse {
  status: number;
  body: unknown;
}

/**
 * Looks up a replay for `(actor, key)` (§9.4). The same key with a different
 * method, route or body is `422 idempotency_key_reused`. Expired rows are ignored.
 */
export async function findReplay(
  ctx: Ctx,
  input: { actorId: string; key: string; method: string; route: string; requestSha256: string },
): Promise<StoredResponse | null> {
  const row = await ctx.q
    .selectFrom("idempotency_keys")
    .selectAll()
    .where("actor_id", "=", input.actorId)
    .where("key", "=", input.key)
    .where("expires_at", ">", ctx.now())
    .executeTakeFirst();
  if (!row) return null;
  if (
    row.method !== input.method ||
    row.route !== input.route ||
    row.request_sha256 !== input.requestSha256
  ) {
    throw new AwikiError(
      "idempotency_key_reused",
      "This Idempotency-Key was used for a different request.",
      {
        hint: "Use a new key for each distinct request; reuse a key only to retry the same request.",
        details: { key: input.key },
      },
    );
  }
  return { status: row.status, body: json.parse(row.response) };
}

/**
 * Stores the response in the same transaction as the write it describes, so a
 * crash can't leave a write without its replay row or the other way round.
 * An expired row for the same key is replaced.
 */
export async function storeReplay(
  ctx: Ctx,
  input: {
    actorId: string;
    key: string;
    method: string;
    route: string;
    requestSha256: string;
    response: StoredResponse;
  },
): Promise<void> {
  const now = ctx.now();
  const row: IdempotencyKeysTable = {
    actor_id: input.actorId,
    key: input.key,
    method: input.method,
    route: input.route,
    request_sha256: input.requestSha256,
    status: input.response.status,
    response: json.stringify(input.response.body),
    created_at: now,
    expires_at: now + IDEMPOTENCY_TTL_MS,
  };
  await ctx.q
    .deleteFrom("idempotency_keys")
    .where("actor_id", "=", input.actorId)
    .where("key", "=", input.key)
    .where("expires_at", "<=", now)
    .execute();
  await ctx.q.insertInto("idempotency_keys").values(row).execute();
}

export async function purgeExpiredReplays(ctx: Ctx): Promise<number> {
  const res = await ctx.q
    .deleteFrom("idempotency_keys")
    .where("expires_at", "<=", ctx.now())
    .executeTakeFirst();
  return Number(res.numDeletedRows);
}
