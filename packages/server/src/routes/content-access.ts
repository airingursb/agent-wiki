/**
 * `POST /pages/:page_id/passes` (§8.3) and `POST /pages/:page_id/unlock`
 * (§12.2, §16.5).
 */
import { type Actor, API_PREFIX, AwikiError, isId, readDenial } from "@awiki/core";
import type { Context, Hono } from "hono";
import { setCookie } from "hono/cookie";
import { verifyPassword } from "../auth/password.js";
import { passKey, secureCookies } from "../config.js";
import {
  PASS_TTL_MS,
  passwordFingerprint,
  signPass,
  signUnlock,
  UNLOCK_TTL_MS,
} from "../content/pass.js";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import { jsonBody } from "../http/body.js";
import { clientIp } from "../http/client-ip.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { denialError } from "../http/pages.js";
import { FixedWindowLimiter } from "../http/rate-limit.js";
import type { Ctx } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";
import { type Clock, readCtx } from "../store/tx.js";
import { getVersion, getVersionByNumber } from "../store/versions.js";

/** Cookie holding the unlock token for one password page. */
export function unlockCookieName(pageId: string): string {
  return `awiki_unlock_${pageId}`;
}

const VERSION_SELECTOR = /^(?:v?([1-9][0-9]{0,8})|(v_[0-9a-hjkmnp-tv-z]{12}))$/;

/** `3`, `v3` or `v_…` (D12) for `page`; null means "not found". */
export async function resolveVersion(ctx: Ctx, page: PagesTable, selector: unknown) {
  if (selector === undefined || selector === null) {
    return page.live_version_id ? await getVersion(ctx, page.live_version_id) : undefined;
  }
  const m = typeof selector === "string" ? VERSION_SELECTOR.exec(selector) : null;
  if (!m) {
    throw new AwikiError("invalid_argument", "`version` must be like `3`, `v3` or `v_…`.", {
      details: { field: "version", reason: "pattern" },
    });
  }
  const v = m[1]
    ? await getVersionByNumber(ctx, page.id, Number(m[1]))
    : await getVersion(ctx, m[2] ?? "");
  return v && v.page_id === page.id ? v : undefined;
}

function pageNotFound(id: string) {
  return new AwikiError("not_found", `No page ${id} that you can see.`, {
    hint: "Check the id, or ask the owner to share the page with you.",
  });
}

/** 10 wrong passwords per page and client per 15 minutes; one per app, shared by the API and the reader form. */
export function unlockLimiter(clock?: Clock): FixedWindowLimiter {
  return new FixedWindowLimiter({ limit: 10, windowMs: 15 * 60 * 1000 }, clock);
}

/** A content pass for a version the actor was just allowed to read (§8.3). */
export function mintPass(
  deps: AppDeps,
  ctx: Ctx,
  actor: Actor,
  page: PagesTable,
  version: VersionsTable,
): { url: string; expiresAt: number } {
  const expiresAt = ctx.now() + PASS_TTL_MS;
  const pass = signPass(passKey(deps.config), {
    v: version.id,
    p: page.id,
    u: actor.kind === "user" ? actor.userId : null,
    exp: expiresAt,
  });
  // An app's `/c/<pass>/` goes to its entry file.
  const file = version.kind === "app" ? "" : "index.html";
  return { url: new URL(`/c/${pass}/${file}`, deps.config.contentUrl).toString(), expiresAt };
}

/**
 * Checks a page password and sets the unlock cookie (§12.2, §16.5). Throws
 * `not_found` for anything but a password page the actor could then read,
 * `forbidden` for a wrong password, `rate_limited` after too many.
 */
export async function unlockPage(
  c: Context<AppEnv>,
  deps: AppDeps,
  failures: FixedWindowLimiter,
  id: string,
  password: string,
): Promise<{ token: string; expiresAt: number }> {
  const { actor } = c.get("auth");
  const ctx = readCtx(deps.db, deps.clock);
  const loaded = isId("page", id) ? await loadPageAccess(ctx, actor, id) : null;
  // Only password pages the caller could see once unlocked; anything else is 404,
  // so this never confirms that other pages exist.
  if (loaded?.page.visibility !== "password" || loaded.page.password_hash === null)
    throw pageNotFound(id);
  const asUnlocked = { ...actor, unlocked: [...actor.unlocked, id] };
  const denial = readDenial(asUnlocked, loaded.access);
  if (denial && (denial.code === "not_found" || denial.code === "gone")) throw pageNotFound(id);
  const key = `${id}|${clientIp(c, deps.config.trustProxy)}`;
  failures.check(key);
  if (!(await verifyPassword(password, loaded.page.password_hash))) {
    failures.hit(key);
    throw new AwikiError("forbidden", "Wrong password.", {
      hint: "Check the password with the page owner.",
      details: { need: "read", reason: "password_required" },
    });
  }
  failures.reset(key);
  const expiresAt = ctx.now() + UNLOCK_TTL_MS;
  const token = signUnlock(passKey(deps.config), {
    p: id,
    f: passwordFingerprint(loaded.page.password_hash),
    exp: expiresAt,
  });
  setCookie(c, unlockCookieName(id), token, {
    path: "/",
    httpOnly: true,
    secure: secureCookies(deps.config),
    sameSite: "Lax",
    maxAge: Math.floor(UNLOCK_TTL_MS / 1000),
  });
  return { token, expiresAt };
}

export function contentAccessRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  unlockFailures: FixedWindowLimiter,
): void {
  const P = API_PREFIX;

  app.post(`${P}/pages/:page_id/passes`, async (c) => {
    const id = c.req.param("page_id");
    const body = await jsonBody(c, { optional: true });
    const { actor } = c.get("auth");
    const ctx = readCtx(deps.db, deps.clock);
    const loaded = isId("page", id) ? await loadPageAccess(ctx, actor, id) : null;
    if (!loaded) throw pageNotFound(id);
    const denial = readDenial(actor, loaded.access);
    if (denial) throw denialError(denial, loaded.page);
    const version = await resolveVersion(ctx, loaded.page, body.version);
    if (!version) {
      throw new AwikiError(
        "not_found",
        `Page ${id} has no version ${String(body.version ?? "live")}.`,
        {
          hint: "List versions with `awiki versions <page>`.",
          next: [`awiki versions ${id} --json`],
        },
      );
    }
    const { url, expiresAt } = mintPass(deps, ctx, actor, loaded.page, version);
    return c.json(
      { url, version: { id: version.id, number: version.number }, expires_at: expiresAt },
      201,
    );
  });

  app.post(`${P}/pages/:page_id/unlock`, async (c) => {
    const id = c.req.param("page_id");
    const body = await jsonBody(c);
    const password = body.password;
    if (typeof password !== "string" || password.length < 1 || password.length > 1024) {
      throw new AwikiError(
        "invalid_argument",
        "`password` must be a string of 1–1024 characters.",
        {
          details: { field: "password", reason: password === undefined ? "missing" : "invalid" },
        },
      );
    }
    const { token, expiresAt } = await unlockPage(c, deps, unlockFailures, id, password);
    return c.json({ page_id: id, expires_at: expiresAt, unlock_token: token });
  });
}
