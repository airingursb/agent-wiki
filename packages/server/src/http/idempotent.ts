/**
 * `Idempotency-Key` for writes (§9.4, D4). The key row commits in the same
 * transaction as the write, so a write never runs twice:
 *
 * - no key → the write runs in a transaction;
 * - a stored response for (actor, key) → replayed with `Idempotent-Replayed: true`
 *   (`422 idempotency_key_reused` if the method, route or body differ);
 * - otherwise the write and its key row commit together. A racing retry fails
 *   on the key's primary key, rolls back, and replays the winner's response.
 */
import { createHash } from "node:crypto";
import { AwikiError } from "@awiki/core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Ctx } from "../store/context.js";
import { findReplay, storeReplay } from "../store/idempotency.js";
import { readCtx, transaction } from "../store/tx.js";
import type { AppDeps, AppEnv } from "./env.js";

const KEY = /^[\x21-\x7e]{1,128}$/;

export interface WriteResult {
  status: ContentfulStatusCode;
  body: unknown;
}

/** The token or session a request came with. */
function credential(c: Context<AppEnv>): string {
  const auth = c.get("auth");
  return auth.token
    ? `token:${auth.token.id}`
    : auth.session
      ? `session:${auth.session.id}`
      : "none";
}

export async function idempotentWrite(
  c: Context<AppEnv>,
  deps: AppDeps,
  o: { actorId: string; route: string; rawBody: string },
  run: (ctx: Ctx) => Promise<WriteResult>,
): Promise<Response> {
  const key = c.req.header("Idempotency-Key");
  if (key === undefined) {
    const r = await transaction(deps.db, run, deps.clock);
    return c.json(r.body as object, r.status);
  }
  if (!KEY.test(key)) {
    throw new AwikiError(
      "invalid_argument",
      "Idempotency-Key must be 1–128 printable ASCII characters.",
      {
        details: { field: "Idempotency-Key", reason: "pattern" },
      },
    );
  }
  const req = {
    actorId: o.actorId,
    key,
    method: c.req.method,
    route: o.route,
    // Bound to the credential as well as the body: another token of the same user
    // (say, one limited to another space) never replays this response; it gets
    // `idempotency_key_reused` instead.
    requestSha256: createHash("sha256")
      .update(`${credential(c)}\n`, "utf8")
      .update(o.rawBody, "utf8")
      .digest("hex"),
  };
  const replay = async () => {
    const stored = await findReplay(readCtx(deps.db, deps.clock), req);
    if (!stored) return null;
    c.header("Idempotent-Replayed", "true");
    return c.json(stored.body as object, stored.status as ContentfulStatusCode);
  };
  const first = await replay();
  if (first) return first;
  try {
    const r = await transaction(
      deps.db,
      async (ctx) => {
        const result = await run(ctx);
        await storeReplay(ctx, { ...req, response: { status: result.status, body: result.body } });
        return result;
      },
      deps.clock,
    );
    return c.json(r.body as object, r.status);
  } catch (err) {
    // Lost a race with a retry of the same request: the winner committed first,
    // so this attempt failed (a unique key, or a domain error such as slug_taken
    // caused by the winner's own write). Replay the winner when its row exists.
    const raced = await replay().catch(() => null);
    if (raced) return raced;
    throw err;
  }
}
