/**
 * Browser pages on the app origin for signing in and approving `awiki login`
 * (§12.6, §12.7). Plain server-rendered forms, no script. The reader UI can
 * replace them later; the flow and checks stay here.
 *
 * Approving a CLI login is the one browser-only write: it is how a CLI gets a
 * token in the first place. Agents without a browser use `awiki login --token`.
 *
 * Everything shown that someone else typed (the CLI's `client` string, names)
 * is HTML-escaped; the `client` string is labelled as unverified, since anyone
 * can start a login with any text.
 */
import { AwikiError, TOKEN_SCOPES } from "@awiki/core";
import type { Context, Hono } from "hono";
import { verifyPassword } from "../auth/password.js";
import { appOrigin } from "../config.js";
import { setSessionCookie } from "../http/auth.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { decideCliLogin, findPendingLogin } from "../store/cli-logins.js";
import { createSession, deleteSession } from "../store/sessions.js";
import { listSpacesForUser } from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUserByHandle } from "../store/users.js";

const DAY = 24 * 60 * 60 * 1000;
const EXPIRY_CHOICES: Record<string, number | null> = {
  "30d": 30 * DAY,
  "90d": 90 * DAY,
  "365d": 365 * DAY,
  never: null,
};

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function page(c: Context, title: string, body: string, status: 200 | 400 | 401 | 404 | 429 = 200) {
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cache-Control", "no-store");
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · agent-wiki</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}code,.code{font:600 1.4rem ui-monospace,monospace;letter-spacing:.1em}fieldset{border:1px solid #ccc;border-radius:6px;margin:1rem 0}label{display:block;margin:.25rem 0}input[type=text],input[type=password],select{width:100%;padding:.4rem;box-sizing:border-box}button{padding:.5rem 1rem;margin-right:.5rem}.muted{color:#666;font-size:.9rem}.err{color:#a00}</style></head><body>${body}</body></html>`,
    status,
  );
}

/** Same-site `next` paths only, so the login form can't redirect elsewhere. */
function safeNext(next: string | undefined): string {
  return next && /^\/(?!\/)[\w\-./?=&%]*$/.test(next) ? next : "/";
}

function sameOrigin(c: Context, deps: AppDeps): boolean {
  return c.req.header("Origin") === appOrigin(deps.config);
}

/** `failures` is the app-wide sign-in limiter, shared with `/api/v1/auth/login`. */
export function loginPages(app: Hono<AppEnv>, deps: AppDeps, failures: FixedWindowLimiter): void {
  const loginForm = (c: Context, next: string, error?: string, status: 401 | 429 = 401) =>
    page(
      c,
      "Sign in",
      `<h1>Sign in</h1>${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}<form method="post" action="/login"><input type="hidden" name="next" value="${escapeHtml(next)}"><label>Handle <input type="text" name="handle" autocomplete="username" required></label><label>Password <input type="password" name="password" autocomplete="current-password" required></label><p><button type="submit">Sign in</button></p></form>`,
      error ? status : 200,
    );

  app.get("/login", (c) => loginForm(c, safeNext(c.req.query("next"))));

  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const next = safeNext(typeof form.next === "string" ? form.next : undefined);
    if (!sameOrigin(c, deps))
      return loginForm(c, next, "This form must be submitted from this site.");
    const handle = typeof form.handle === "string" ? form.handle : "";
    const password = typeof form.password === "string" ? form.password : "";
    try {
      failures.check(handle);
    } catch {
      return loginForm(c, next, "Too many failed attempts. Wait a few minutes and try again.", 429);
    }
    const ctx = readCtx(deps.db, deps.clock);
    const user = handle ? await getUserByHandle(ctx, handle) : undefined;
    const ok = await verifyPassword(password, user?.password_hash ?? null);
    if (!user || !ok || user.disabled_at !== null) {
      failures.hit(handle);
      return loginForm(c, next, "Wrong handle or password.");
    }
    failures.reset(handle);
    const previous = c.get("auth").session;
    if (previous) await deleteSession(ctx, previous.id);
    const { secret } = await createSession(ctx, user.id, c.req.header("User-Agent") ?? null);
    setSessionCookie(c, deps.config, secret);
    return c.redirect(next, 303);
  });

  app.get("/login/cli", async (c) => {
    const code = (c.req.query("code") ?? "").toUpperCase();
    const auth = c.get("auth");
    // A browser session only: an API token, whatever its scopes, must not
    // approve a login, or a read-only token could mint a wider one.
    if (!auth.user || !auth.session)
      return c.redirect(`/login?next=${encodeURIComponent(`/login/cli?code=${code}`)}`, 303);
    const ctx = readCtx(deps.db, deps.clock);
    const pending = await findPendingLogin(ctx, code);
    if (!pending) {
      return page(
        c,
        "Login request",
        "<h1>Login request not found</h1><p>It may have expired or already been answered. Run <code>awiki login</code> again.</p>",
        404,
      );
    }
    const spaces = await listSpacesForUser(ctx, auth.user.id);
    const scopeBoxes = TOKEN_SCOPES.filter((s) => pending.requestedScopes.includes(s))
      .map((s) => `<label><input type="checkbox" name="scopes" value="${s}" checked> ${s}</label>`)
      .join("");
    const spaceOptions = spaces
      .map((s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`)
      .join("");
    return page(
      c,
      "Approve CLI login",
      `<h1>Approve a CLI login</h1>
<p>Check that your terminal shows this code:</p><p class="code">${escapeHtml(pending.code)}</p>
<p class="muted">Client (as reported by the CLI, not verified): ${escapeHtml(pending.client ?? "unknown")}</p>
<p>Signed in as <strong>${escapeHtml(auth.user.handle)}</strong>. Only approve a login you started yourself.</p>
<form method="post" action="/login/cli"><input type="hidden" name="code" value="${escapeHtml(pending.code)}">
<fieldset><legend>Scopes</legend>${scopeBoxes}</fieldset>
<label>Limit to space <select name="space"><option value="">Any space I can access</option>${spaceOptions}</select></label>
<label>Expires <select name="expires"><option value="90d">in 90 days</option><option value="30d">in 30 days</option><option value="365d">in a year</option><option value="never">never</option></select></label>
<p><button type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></p></form>`,
    );
  });

  app.post("/login/cli", async (c) => {
    const auth = c.get("auth");
    const form = await c.req.parseBody({ all: true });
    const code = typeof form.code === "string" ? form.code : "";
    // A browser session only: an API token, whatever its scopes, must not
    // approve a login, or a read-only token could mint a wider one.
    if (!auth.user || !auth.session) {
      // Includes a session cookie ignored for a cross-site POST (CSRF).
      return c.redirect(`/login?next=${encodeURIComponent(`/login/cli?code=${code}`)}`, 303);
    }
    const userId = auth.user.id;
    const approve = form.decision === "approve";
    const scopes = ([] as unknown[])
      .concat(form.scopes ?? [])
      .filter((s): s is string => typeof s === "string");
    const ctx = readCtx(deps.db, deps.clock);
    let spaceId: string | null = null;
    if (approve && typeof form.space === "string" && form.space !== "") {
      const space = (await listSpacesForUser(ctx, userId)).find((s) => s.name === form.space);
      if (!space) return page(c, "Login request", `<p class="err">Unknown space.</p>`, 400);
      spaceId = space.id;
    }
    const expiry = EXPIRY_CHOICES[typeof form.expires === "string" ? form.expires : "90d"];
    if (approve && (scopes.length === 0 || expiry === undefined)) {
      return page(
        c,
        "Login request",
        `<p class="err">Choose at least one scope and an expiry.</p>`,
        400,
      );
    }
    let done: boolean;
    try {
      done = await transaction(
        deps.db,
        (tx) =>
          decideCliLogin(
            tx,
            code,
            userId,
            approve
              ? {
                  approve: true,
                  scopes,
                  spaceId,
                  tokenExpiresAt:
                    expiry === null || expiry === undefined ? null : tx.now() + expiry,
                }
              : { approve: false },
          ),
        deps.clock,
      );
    } catch (err) {
      if (err instanceof AwikiError)
        return page(c, "Login request", `<p class="err">${escapeHtml(err.message)}</p>`, 400);
      throw err;
    }
    if (!done) {
      return page(
        c,
        "Login request",
        "<h1>Login request not found</h1><p>It may have expired or already been answered.</p>",
        404,
      );
    }
    return page(
      c,
      approve ? "Approved" : "Denied",
      approve
        ? "<h1>Approved</h1><p>You can go back to your terminal.</p>"
        : "<h1>Denied</h1><p>The CLI will not get a token.</p>",
    );
  });
}
