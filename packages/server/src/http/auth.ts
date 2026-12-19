/**
 * Authentication (§4.4 step 1, §12.6, §12.7): turns the request's credentials
 * into an `Actor` for the permission predicates.
 *
 * - `Authorization: Bearer awiki_…` → the token's user with the token's
 *   scopes and space. A bad bearer is `401 unauthenticated`, never anonymous,
 *   so a script with a revoked token fails loudly.
 * - Else the session cookie → the user with every scope. On state-changing
 *   methods the cookie counts only when `Origin` is the app origin (CSRF,
 *   §16.3); otherwise the request is anonymous.
 * - Else anonymous.
 */
import { type Actor, AwikiError, type TokenScope } from "@awiki/core";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { appOrigin, passKey, type ServerConfig, secureCookies } from "../config.js";
import { passwordFingerprint, type Unlock, verifyUnlock } from "../content/pass.js";
import { json } from "../store/context.js";
import { lookupSession, SESSION_TTL_MS } from "../store/sessions.js";
import { authenticateToken, touchToken } from "../store/tokens.js";
import { readCtx } from "../store/tx.js";
import { getUser } from "../store/users.js";
import type { AppDeps, AppEnv, Auth } from "./env.js";

export const SESSION_COOKIE = "awiki_session";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const ANONYMOUS: Auth = {
  actor: { kind: "anonymous", unlocked: [] },
  user: null,
  token: null,
  session: null,
  cookieIgnored: false,
};

function unauthenticated(reason: "missing" | "invalid" | "expired" | "revoked", message: string) {
  return new AwikiError("unauthenticated", message, {
    hint:
      reason === "missing"
        ? "Sign in with `awiki login <url>`, or pass a token with `--token` / AWIKI_TOKEN."
        : "Create a new token with `awiki token create`, or sign in again with `awiki login <url>`.",
    details: { reason },
  });
}

export function authMiddleware(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set("auth", await withUnlocks(c, deps, await authenticate(c, deps)));
    await next();
  };
}

const UNLOCK_COOKIE = /^awiki_unlock_(pg_[0-9a-z]{12})$/;

/**
 * Password pages this request has unlocked (§12.2): from unlock cookies set by
 * `POST /pages/:id/unlock`, and from `X-Awiki-Unlock` (comma-separated tokens)
 * for clients without cookies. A token counts only while its page is still a
 * password page with the same password: it carries a fingerprint of the
 * password hash, so a new password (or visibility) revokes it. Invalid tokens
 * are ignored; each only ever adds read access to the one page it names.
 */
async function withUnlocks(c: Context<AppEnv>, deps: AppDeps, auth: Auth): Promise<Auth> {
  const key = passKey(deps.config);
  const ctx = readCtx(deps.db, deps.clock);
  const now = ctx.now();
  const claims: Unlock[] = [];
  for (const [name, value] of Object.entries(getCookie(c))) {
    const m = UNLOCK_COOKIE.exec(name);
    const u = m ? verifyUnlock(key, value, now) : null;
    if (u && u.p === m?.[1]) claims.push(u);
  }
  for (const token of (c.req.header("X-Awiki-Unlock") ?? "").split(",").slice(0, 50)) {
    const u = token.trim() ? verifyUnlock(key, token.trim(), now) : null;
    if (u) claims.push(u);
  }
  if (claims.length === 0) return auth;
  const pages = await ctx.q
    .selectFrom("pages")
    .select(["id", "visibility", "password_hash"])
    .where("id", "in", [...new Set(claims.map((u) => u.p))].slice(0, 50))
    .execute();
  const current = new Map(
    pages
      .filter((p) => p.visibility === "password" && p.password_hash !== null)
      .map((p) => [p.id, passwordFingerprint(p.password_hash as string)]),
  );
  const ids = new Set(claims.filter((u) => current.get(u.p) === u.f).map((u) => u.p));
  if (ids.size === 0) return auth;
  return { ...auth, actor: { ...auth.actor, unlocked: [...ids] } };
}

async function authenticate(c: Context<AppEnv>, deps: AppDeps): Promise<Auth> {
  const ctx = readCtx(deps.db, deps.clock);
  const header = c.req.header("Authorization");
  if (header !== undefined) {
    const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!m) throw unauthenticated("invalid", "The Authorization header must be `Bearer <token>`.");
    const result = await authenticateToken(ctx, m[1] ?? "");
    if ("problem" in result) {
      const what = { invalid: "is not valid", expired: "has expired", revoked: "was revoked" }[
        result.problem
      ];
      throw unauthenticated(result.problem, `This API token ${what}.`);
    }
    const token = result.token;
    const user = await getUser(ctx, token.user_id);
    if (!user || user.disabled_at !== null)
      throw unauthenticated("revoked", "This account is disabled.");
    await touchToken(ctx, token.id);
    const actor: Actor = {
      kind: "user",
      userId: user.id,
      role: user.role,
      token: {
        id: token.id,
        scopes: json.parse<TokenScope[]>(token.scopes),
        spaceId: token.space_id,
      },
      unlocked: [],
    };
    return { actor, user, token, session: null, cookieIgnored: false };
  }

  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie === undefined) return ANONYMOUS;
  if (!SAFE_METHODS.has(c.req.method) && c.req.header("Origin") !== appOrigin(deps.config)) {
    return { ...ANONYMOUS, cookieIgnored: true };
  }
  const found = await lookupSession(ctx, cookie);
  if (!found) {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return ANONYMOUS;
  }
  if (found.renewed) setSessionCookie(c, deps.config, cookie);
  const actor: Actor = {
    kind: "user",
    userId: found.user.id,
    role: found.user.role,
    token: null,
    unlocked: [],
  };
  return { actor, user: found.user, token: null, session: found.session, cookieIgnored: false };
}

export function setSessionCookie(c: Context, config: ServerConfig, secret: string): void {
  setCookie(c, SESSION_COOKIE, secret, {
    path: "/",
    httpOnly: true,
    secure: secureCookies(config),
    sameSite: "Lax",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** The signed-in user, or `401 unauthenticated` (`missing`). */
export function requireUser(c: Context<AppEnv>) {
  const auth = c.get("auth");
  if (!auth.user || auth.actor.kind !== "user") {
    const err = unauthenticated("missing", "Sign in first.");
    if (auth.cookieIgnored) {
      throw new AwikiError(
        "unauthenticated",
        "Browser requests that change something must come from this site.",
        {
          hint: "The session cookie was ignored because the request's Origin is not the app origin (CSRF protection).",
          details: { reason: "missing" },
        },
      );
    }
    throw err;
  }
  return { ...auth, user: auth.user, actor: auth.actor };
}

/**
 * The signed-in user, holding `scope`. Sessions carry every scope; tokens
 * need it listed. Missing → `403 forbidden` with `need` and `reason: scope`.
 */
export function requireScope(c: Context<AppEnv>, scope: TokenScope) {
  const auth = requireUser(c);
  if (auth.token && !json.parse<string[]>(auth.token.scopes).includes(scope)) {
    throw new AwikiError("forbidden", `This token lacks the \`${scope}\` scope.`, {
      hint: `Create a token with --scopes including ${scope}, or sign in with \`awiki login <url>\`.`,
      details: { need: scope, reason: "scope" },
    });
  }
  return auth;
}
