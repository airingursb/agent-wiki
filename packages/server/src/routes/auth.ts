/**
 * `/auth/login`, `/auth/logout`, `/auth/cli/start`, `/auth/cli/poll`, `/me`
 * (§12.6, §12.7, api/openapi.yaml › auth).
 */
import { API_PREFIX, AwikiError } from "@awiki/core";
import type { Hono } from "hono";
import { verifyPassword } from "../auth/password.js";
import { clearSessionCookie, requireUser, setSessionCookie } from "../http/auth.js";
import { field, jsonBody } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { FixedWindowLimiter } from "../http/rate-limit.js";
import { meJson, tokenJson, userRef } from "../http/serialize.js";
import {
  CLI_POLL_INTERVAL_MS,
  LoginAlreadyClaimed,
  pollCliLogin,
  startCliLogin,
} from "../store/cli-logins.js";
import { createSession, deleteSession } from "../store/sessions.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser, getUserByHandle } from "../store/users.js";

/** 10 failed sign-ins per handle per 15 minutes (§9.8). */
const LOGIN_FAILURES = { limit: 10, windowMs: 15 * 60 * 1000 };

export function authRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const failures = new FixedWindowLimiter(LOGIN_FAILURES, deps.clock);
  const P = API_PREFIX;

  app.post(`${P}/auth/login`, async (c) => {
    const body = await jsonBody(c);
    const handle = field.string(body, "handle", { max: 64 });
    const password = field.string(body, "password", { max: 1024 });
    failures.check(handle);
    const ctx = readCtx(deps.db, deps.clock);
    const user = await getUserByHandle(ctx, handle);
    const ok = await verifyPassword(password, user?.password_hash ?? null);
    if (!user || !ok || user.disabled_at !== null) {
      failures.hit(handle);
      throw new AwikiError("unauthenticated", "Wrong handle or password.", {
        hint: "Check both and try again; an administrator can reset the password.",
        details: { reason: "invalid" },
      });
    }
    failures.reset(handle);
    // Rotate: a new session on every sign-in, and drop the one in the cookie (§16.3).
    const previous = c.get("auth").session;
    if (previous) await deleteSession(ctx, previous.id);
    const { session, secret } = await createSession(
      ctx,
      user.id,
      c.req.header("User-Agent") ?? null,
    );
    setSessionCookie(c, deps.config, secret);
    return c.json(
      await meJson(ctx, {
        actor: { kind: "user", userId: user.id, role: user.role, token: null, unlocked: [] },
        user,
        token: null,
        session,
        cookieIgnored: false,
      }),
    );
  });

  app.post(`${P}/auth/logout`, async (c) => {
    const auth = requireUser(c);
    if (!auth.session) {
      throw new AwikiError(
        "invalid_argument",
        "Logout ends a browser session; this request used an API token.",
        {
          hint: "Revoke the token instead: `awiki token revoke <tk_…>`, or `awiki logout` locally.",
          details: { field: "Authorization", reason: "token" },
        },
      );
    }
    await deleteSession(readCtx(deps.db, deps.clock), auth.session.id);
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.get(`${P}/me`, async (c) =>
    c.json(await meJson(readCtx(deps.db, deps.clock), c.get("auth"))),
  );

  app.post(`${P}/auth/cli/start`, async (c) => {
    const body = await jsonBody(c, { optional: true });
    const client = field.string(body, "client", { max: 200, optional: true }) ?? null;
    const scopes = field.stringArray(body, "scopes", { optional: true, max: 10 });
    const ctx = readCtx(deps.db, deps.clock);
    const { code, pollToken, expiresAt } = await startCliLogin(ctx, { client, scopes });
    const verify = new URL("/login/cli", deps.config.publicUrl);
    verify.searchParams.set("code", code);
    return c.json(
      {
        code,
        verify_url: verify.toString(),
        poll_token: pollToken,
        interval_ms: CLI_POLL_INTERVAL_MS,
        expires_at: expiresAt,
      },
      201,
    );
  });

  app.post(`${P}/auth/cli/poll`, async (c) => {
    const body = await jsonBody(c);
    const pollToken = field.string(body, "poll_token", { max: 200 });
    let result: Awaited<ReturnType<typeof pollCliLogin>>;
    try {
      result = await transaction(deps.db, (ctx) => pollCliLogin(ctx, pollToken), deps.clock);
    } catch (err) {
      if (err instanceof LoginAlreadyClaimed) return c.json({ state: "expired" });
      throw err;
    }
    if (result.state !== "approved") return c.json({ state: result.state });
    const ctx = readCtx(deps.db, deps.clock);
    const user = await getUser(ctx, result.userId);
    return c.json({
      state: "approved",
      token: result.secret,
      token_info: await tokenJson(ctx, result.token),
      user: user ? userRef(user) : undefined,
    });
  });
}
