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
import { escapeHtml, type HtmlPageOptions, htmlPage } from "../http/html.js";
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

function page(
  c: Context,
  title: string,
  body: string,
  status: 200 | 400 | 401 | 404 | 429 = 200,
  options: HtmlPageOptions = {},
) {
  return htmlPage(c, title, body, status, options);
}

/** What each scope lets the token do, shown next to its checkbox. */
const SCOPE_HINTS: Record<string, string> = {
  read: "read pages",
  write: "publish and edit",
  comment: "comment and react",
  share: "change who can open",
  tokens: "manage tokens",
  admin: "deployment admin",
};

const NOT_FOUND = (again: string) =>
  `<h1>Login request not found</h1><p>It may have expired or already been answered.${again}</p>`;

/** An error on the approval form, with a way back to it. */
const requestError = (message: string, code: string) =>
  `<h1>Login request</h1><p class="err" role="alert">${escapeHtml(message)}</p><p><a href="/login/cli?code=${encodeURIComponent(code)}">Back to the request</a></p>`;

/** Same-site `next` paths only, so the login form can't redirect elsewhere. */
export function safeNext(next: string | undefined): string {
  return next && /^\/(?!\/)[\w\-./?=&%@]*$/.test(next) ? next : "/";
}

export function sameOrigin(c: Context, deps: AppDeps): boolean {
  return c.req.header("Origin") === appOrigin(deps.config);
}

const WRONG_PASSWORD = "Wrong handle or password.";

interface LoginFormState {
  handle?: string;
  error?: string;
  status?: 401 | 429;
}

/**
 * Why the visitor is here, from `next`. Never the page's title: someone who
 * is sent to sign in may not be allowed to know it (hard rule 9).
 */
function nextNote(next: string): string {
  if (next.startsWith("/p/"))
    return `<p class="note">Sign in to open this page. You'll go straight back to it.</p>`;
  if (next === "/share")
    return `<p class="note">Sign in to open the page that was shared with you.</p>`;
  if (next.startsWith("/login/cli"))
    return `<p class="note">Sign in to approve a login from your terminal.</p>`;
  return "";
}

/** `failures` is the app-wide sign-in limiter, shared with `/api/v1/auth/login`. */
export function loginPages(app: Hono<AppEnv>, deps: AppDeps, failures: FixedWindowLimiter): void {
  const agentHint = () =>
    `<p class="hint">Signing in an agent instead? Run <code>awiki login ${escapeHtml(appOrigin(deps.config))}</code> where it works; you approve it here.</p>`;

  const loginForm = (c: Context, next: string, state: LoginFormState = {}) => {
    const wrong = state.error === WRONG_PASSWORD;
    const banner =
      state.error && !wrong ? `<p class="err" role="alert">${escapeHtml(state.error)}</p>` : "";
    const signedIn = c.get("auth").user as { handle: string } | null | undefined;
    const intro = signedIn
      ? `<p class="note">You're signed in as <strong>@${escapeHtml(signedIn.handle)}</strong>. <a href="${escapeHtml(next)}">Continue</a>, or sign in as someone else.</p>`
      : nextNote(next);
    const handle = state.handle ?? "";
    return page(
      c,
      "Sign in",
      `<h1>Sign in</h1>${intro}${banner}<form method="post" action="/login"><input type="hidden" name="next" value="${escapeHtml(next)}">
<label class="field">Handle <input type="text" name="handle" value="${escapeHtml(handle)}" autocomplete="username" autocapitalize="none" spellcheck="false" required${handle ? "" : " autofocus"}></label>
<div class="field"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required${handle ? " autofocus" : ""}${wrong ? ' aria-invalid="true" aria-describedby="password-err"' : ""}>${wrong ? `<span class="field-err" id="password-err" role="alert">${WRONG_PASSWORD}</span>` : ""}</div>
<button type="submit" class="btn">Sign in</button>
<p class="hint">No account? Ask an admin for an invite link.</p></form>`,
      state.error ? (state.status ?? 401) : 200,
      { after: agentHint() },
    );
  };

  app.get("/login", (c) => loginForm(c, safeNext(c.req.query("next"))));

  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const next = safeNext(typeof form.next === "string" ? form.next : undefined);
    if (!sameOrigin(c, deps))
      return loginForm(c, next, { error: "This form must be submitted from this site." });
    const handle = typeof form.handle === "string" ? form.handle : "";
    const password = typeof form.password === "string" ? form.password : "";
    try {
      failures.check(handle);
    } catch {
      return loginForm(c, next, {
        handle,
        error: "Too many failed attempts. Wait a few minutes and try again.",
        status: 429,
      });
    }
    const ctx = readCtx(deps.db, deps.clock);
    const user = handle ? await getUserByHandle(ctx, handle) : undefined;
    const ok = await verifyPassword(password, user?.password_hash ?? null);
    if (!user || !ok || user.disabled_at !== null) {
      failures.hit(handle);
      return loginForm(c, next, { handle, error: WRONG_PASSWORD });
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
      return page(c, "Login request", NOT_FOUND(" Run <code>awiki login</code> again."), 404);
    }
    const spaces = await listSpacesForUser(ctx, auth.user.id);
    const scopeBoxes = TOKEN_SCOPES.filter((s) => pending.requestedScopes.includes(s))
      .map(
        (s) =>
          `<label class="check"><input type="checkbox" name="scopes" value="${s}" checked> <span>${s} <span class="muted">· ${SCOPE_HINTS[s] ?? ""}</span></span></label>`,
      )
      .join("");
    const spaceOptions = spaces
      .map((s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`)
      .join("");
    return page(
      c,
      "Approve CLI login",
      `<h1>Approve a CLI login</h1>
<p>Check that your terminal shows this code:</p><p class="code">${escapeHtml(pending.code)}</p>
<p class="warn">Only approve a login you started yourself. The client name below comes from the CLI and is not verified: <strong>${escapeHtml(pending.client ?? "unknown")}</strong></p>
<p class="hint">Signed in as <strong>@${escapeHtml(auth.user.handle)}</strong>. The token acts as you.</p>
<form method="post" action="/login/cli"><input type="hidden" name="code" value="${escapeHtml(pending.code)}">
<fieldset><legend>Scopes</legend>${scopeBoxes}</fieldset>
<label class="field">Limit to space <select name="space"><option value="">Any space I can access</option>${spaceOptions}</select></label>
<label class="field">Expires <select name="expires"><option value="90d">in 90 days</option><option value="30d">in 30 days</option><option value="365d">in a year</option><option value="never">never</option></select></label>
<div class="actions"><button type="submit" name="decision" value="deny" class="btn btn-secondary">Deny</button><button type="submit" name="decision" value="approve" class="btn">Approve</button></div></form>`,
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
      if (!space) return page(c, "Login request", requestError("Unknown space.", code), 400);
      spaceId = space.id;
    }
    const expiry = EXPIRY_CHOICES[typeof form.expires === "string" ? form.expires : "90d"];
    if (approve && (scopes.length === 0 || expiry === undefined)) {
      return page(
        c,
        "Login request",
        requestError("Choose at least one scope and an expiry.", code),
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
        return page(c, "Login request", requestError(err.message, code), 400);
      throw err;
    }
    if (!done) {
      return page(c, "Login request", NOT_FOUND(""), 404);
    }
    return page(
      c,
      approve ? "Approved" : "Denied",
      approve
        ? `<h1>Approved</h1><p>You can go back to your terminal; it picks up the token by itself.</p><p class="hint">Changed your mind? Revoke it under <a href="/account#tokens">Account › Agents and tokens</a>.</p>`
        : "<h1>Denied</h1><p>The CLI will not get a token. You can close this tab.</p>",
    );
  });
}
