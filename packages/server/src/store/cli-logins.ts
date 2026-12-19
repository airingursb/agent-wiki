/**
 * `awiki login` browser approval (§12.6), over the `cli_logins` table.
 *
 * start → the CLI shows `code` and opens the verify page; the signed-in user
 * approves (choosing scopes ⊆ requested, an optional space and expiry) or
 * denies; the CLI polls with its secret poll token. The token is minted by the
 * poll that claims an approved row, so its plaintext is never stored, and it
 * is returned at most once (see the comment on the table in 0001_init.sql).
 */
import { randomInt } from "node:crypto";
import { AwikiError, type TokenScope } from "@awiki/core";
import type { CliLoginsTable } from "../db/schema.js";
import { type Ctx, json } from "./context.js";
import { hashSecret, randomSecret } from "./secrets.js";
import { checkScopes, createToken, type TokenInfo } from "./tokens.js";

/** A login request lives 10 minutes. */
export const CLI_LOGIN_TTL_MS = 10 * 60 * 1000;
/** How often the CLI should poll. Faster polls get `429`. */
export const CLI_POLL_INTERVAL_MS = 2000;
/** `read write comment share` (§12.6). */
export const DEFAULT_LOGIN_SCOPES: TokenScope[] = ["read", "write", "comment", "share"];

/** No 0/O, 1/I/L, so the code survives being read aloud. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newLoginCode(): string {
  const pick = () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  const part = () => Array.from({ length: 4 }, pick).join("");
  return `${part()}-${part()}`;
}

export const LOGIN_CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

export async function startCliLogin(
  ctx: Ctx,
  input: { client: string | null; scopes?: readonly string[] | undefined },
): Promise<{ code: string; pollToken: string; expiresAt: number }> {
  const scopes = input.scopes ? checkScopes(input.scopes) : DEFAULT_LOGIN_SCOPES;
  const pollToken = randomSecret();
  const now = ctx.now();
  const row: CliLoginsTable = {
    poll_hash: hashSecret(pollToken),
    code: newLoginCode(),
    client: input.client?.slice(0, 200) ?? null,
    requested_scopes: json.stringify(scopes),
    user_id: null,
    scopes: null,
    token_space_id: null,
    token_expires_at: null,
    token_id: null,
    created_at: now,
    expires_at: now + CLI_LOGIN_TTL_MS,
    approved_at: null,
    denied_at: null,
    consumed_at: null,
    last_polled_at: null,
  };
  await ctx.q.insertInto("cli_logins").values(row).execute();
  return { code: row.code, pollToken, expiresAt: row.expires_at };
}

export interface PendingLogin {
  code: string;
  client: string | null;
  requestedScopes: TokenScope[];
  expiresAt: number;
}

/** A login that can still be approved or denied, by its code; null otherwise. */
export async function findPendingLogin(ctx: Ctx, code: string): Promise<PendingLogin | null> {
  if (!LOGIN_CODE.test(code)) return null;
  const row = await ctx.q
    .selectFrom("cli_logins")
    .selectAll()
    .where("code", "=", code)
    .where("expires_at", ">", ctx.now())
    .where("approved_at", "is", null)
    .where("denied_at", "is", null)
    .executeTakeFirst();
  if (!row) return null;
  return {
    code: row.code,
    client: row.client,
    requestedScopes: json.parse<TokenScope[]>(row.requested_scopes),
    expiresAt: row.expires_at,
  };
}

export type LoginDecision =
  | {
      approve: true;
      scopes: readonly string[];
      spaceId: string | null;
      tokenExpiresAt: number | null;
    }
  | { approve: false };

/**
 * Approves or denies a pending login as `userId`. Approved scopes must be a
 * subset of what the CLI asked for. Returns false when the code is unknown,
 * expired or already decided.
 */
export async function decideCliLogin(
  ctx: Ctx,
  code: string,
  userId: string,
  decision: LoginDecision,
): Promise<boolean> {
  const pending = await findPendingLogin(ctx, code);
  if (!pending) return false;
  const now = ctx.now();
  let update: Partial<CliLoginsTable>;
  if (decision.approve) {
    const scopes = checkScopes(decision.scopes);
    const extra = scopes.filter((s) => !pending.requestedScopes.includes(s));
    if (extra.length > 0) {
      throw new AwikiError("invalid_argument", `The CLI did not ask for: ${extra.join(", ")}.`, {
        hint: "Approve the requested scopes or fewer.",
        details: { field: "scopes", reason: "not_requested" },
      });
    }
    if (decision.tokenExpiresAt !== null && decision.tokenExpiresAt <= now) {
      throw new AwikiError("invalid_argument", "The token expiry is in the past.", {
        details: { field: "expires_at", reason: "past" },
      });
    }
    update = {
      user_id: userId,
      scopes: json.stringify(scopes),
      token_space_id: decision.spaceId,
      token_expires_at: decision.tokenExpiresAt,
      approved_at: now,
    };
  } else {
    update = { user_id: userId, denied_at: now };
  }
  const res = await ctx.q
    .updateTable("cli_logins")
    .set(update)
    .where("code", "=", code)
    .where("approved_at", "is", null)
    .where("denied_at", "is", null)
    .where("expires_at", ">", now)
    .executeTakeFirst();
  return Number(res.numUpdatedRows) === 1;
}

/** Thrown inside the poll transaction when a concurrent poll won; see `pollCliLogin`. */
export class LoginAlreadyClaimed extends Error {
  constructor() {
    super("login already claimed");
  }
}

export type PollResult =
  | { state: "pending" | "denied" | "expired" }
  | { state: "approved"; secret: string; token: TokenInfo; userId: string };

/**
 * One poll. Unknown poll token → `401 unauthenticated` (`invalid`); polling
 * faster than the interval → `429 rate_limited`. Run inside a transaction:
 * the token insert and the claim commit together, and a second poll racing
 * the first finds the row already consumed.
 */
export async function pollCliLogin(ctx: Ctx, pollToken: string): Promise<PollResult> {
  const pollHash = hashSecret(pollToken);
  const row = await ctx.q
    .selectFrom("cli_logins")
    .selectAll()
    .where("poll_hash", "=", pollHash)
    .executeTakeFirst();
  if (!row) {
    throw new AwikiError("unauthenticated", "Unknown login request.", {
      hint: "Start again with `awiki login <url>`.",
      details: { reason: "invalid" },
    });
  }
  const now = ctx.now();
  if (row.consumed_at !== null || row.expires_at <= now) return { state: "expired" };
  if (row.denied_at !== null) return { state: "denied" };
  if (row.last_polled_at !== null && now - row.last_polled_at < CLI_POLL_INTERVAL_MS / 2) {
    const retry = CLI_POLL_INTERVAL_MS - (now - row.last_polled_at);
    throw new AwikiError("rate_limited", "Polling too fast.", {
      hint: `Wait ${CLI_POLL_INTERVAL_MS} ms between polls.`,
      details: { retry_after_ms: retry },
    });
  }
  if (row.approved_at === null || row.user_id === null || row.scopes === null) {
    await ctx.q
      .updateTable("cli_logins")
      .set({ last_polled_at: now })
      .where("poll_hash", "=", pollHash)
      .execute();
    return { state: "pending" };
  }
  const { token, secret } = await createToken(ctx, {
    userId: row.user_id,
    name: row.client ? `cli: ${row.client}`.slice(0, 100) : "cli login",
    scopes: json.parse<string[]>(row.scopes),
    spaceId: row.token_space_id,
    expiresAt: row.token_expires_at,
  });
  const claimed = await ctx.q
    .updateTable("cli_logins")
    .set({ consumed_at: now, token_id: token.id, last_polled_at: now })
    .where("poll_hash", "=", pollHash)
    .where("approved_at", "is not", null)
    .where("consumed_at", "is", null)
    .executeTakeFirst();
  if (Number(claimed.numUpdatedRows) !== 1) {
    // Another poll claimed it first. Throwing rolls our token back with the
    // transaction; the route reports `expired`, like any consumed login.
    throw new LoginAlreadyClaimed();
  }
  return { state: "approved", secret, token, userId: row.user_id };
}
