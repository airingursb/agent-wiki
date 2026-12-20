/**
 * The reader on the app origin (§8.1, §8.2, §8.7):
 *
 * - `GET /p/:id[@n]` serves the shell page: hashed shell assets, the page data
 *   as JSON in `<script type="application/json" id="awiki-shell">`, and a pass
 *   URL for the sandboxed iframe on the content origin. Author HTML never
 *   reaches this origin (hard rule 7).
 * - `POST /p/:id/unlock` is the password form for password pages.
 * - `GET /_shell/assets/:file` serves the built shell.
 *
 * Only readers get the shell, so only readers see the title. Everyone else gets
 * the same neutral page whether or not the page exists (hard rule 9): sign-in
 * for anonymous visitors, a 404 for signed-in ones.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Actor,
  AwikiError,
  isId,
  manageDenial,
  type PageAccess,
  readDenial,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import { contentOrigin } from "../config.js";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { escapeHtml, htmlPage } from "../http/html.js";
import { displayOf } from "../http/page-json.js";
import { parseVersionSelector, resolveVersion } from "../http/pages.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { loadPageAccess } from "../store/pages.js";
import { getSpace } from "../store/spaces.js";
import { readCtx } from "../store/tx.js";
import { getUser } from "../store/users.js";
import { mintPass, unlockPage } from "./content-access.js";
import { sameOrigin } from "./login-pages.js";

const DEFAULT_SHELL_DIR = fileURLToPath(new URL("../../../reader/dist/shell", import.meta.url));
const SHELL_ENTRY = "src/shell/main.tsx";
const PAGE_REF = /^(pg_[0-9a-hjkmnp-tv-z]{12})(?:@([^/]{1,64}))?$/;
const ASSET = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(js|css|map)$/;

interface ShellAssets {
  js: string;
  css: string[];
}

/**
 * Embeds JSON in a `<script type="application/json">`: `<`, `>` and `&` are
 * escaped so no value can close the element or start a comment, and U+2028/9
 * for old parsers.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function readerRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  unlockFailures: FixedWindowLimiter,
): void {
  const shellDir = deps.config.shellDir ?? DEFAULT_SHELL_DIR;
  let assets: Promise<ShellAssets | null> | undefined;
  const loadAssets = () => {
    assets ??= readFile(join(shellDir, ".vite", "manifest.json"), "utf8")
      .then((text) => {
        const entry = (JSON.parse(text) as Record<string, { file?: string; css?: string[] }>)[
          SHELL_ENTRY
        ];
        return entry?.file ? { js: entry.file, css: entry.css ?? [] } : null;
      })
      .catch(() => null)
      .then((found) => {
        // Don't remember a missing build: after `pnpm build` the next request finds it.
        if (!found) assets = undefined;
        return found;
      });
    return assets;
  };

  app.get("/_shell/assets/:file", async (c) => {
    const file = c.req.param("file");
    if (!ASSET.test(file)) return c.text("Not found", 404);
    const bytes = await readFile(join(shellDir, "assets", file)).catch(() => null);
    if (!bytes) return c.text("Not found", 404);
    const type = file.endsWith(".css")
      ? "text/css"
      : file.endsWith(".js")
        ? "text/javascript"
        : "application/json";
    return new Response(bytes, {
      headers: {
        "Content-Type": `${type}; charset=utf-8`,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  /** The neutral answer for anyone who can't read the page; never names it. */
  const cannotRead = (c: Context<AppEnv>, ref: string, actor: Actor) => {
    if (actor.kind === "anonymous")
      return c.redirect(`/login?next=${encodeURIComponent(`/p/${ref}`)}`, 303);
    return htmlPage(
      c,
      "Page not found",
      "<h1>Page not found</h1><p>There is no page here that you can read. If someone shared a link with you, ask them to share the page with your account.</p>",
      404,
    );
  };

  const unlockForm = (
    c: Context<AppEnv>,
    ref: string,
    pageId: string,
    error?: string,
    status: 401 | 403 | 429 = 403,
  ) =>
    htmlPage(
      c,
      "Password required",
      `<h1>This page is password-protected</h1>${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}<form method="post" action="/p/${escapeHtml(pageId)}/unlock"><input type="hidden" name="ref" value="${escapeHtml(ref)}"><label>Password <input type="password" name="password" autocomplete="current-password" required></label><p><button type="submit">Open page</button></p></form><p class="muted">Agents: <code>awiki get ${escapeHtml(pageId)} --password &lt;password&gt;</code></p>`,
      status,
    );

  app.get("/p/:ref", async (c) => {
    const ref = c.req.param("ref");
    const { actor } = c.get("auth");
    const m = PAGE_REF.exec(ref);
    if (!m) return cannotRead(c, ref, actor);
    const pageId = m[1] as string;
    const ctx = readCtx(deps.db, deps.clock);
    const loaded = isId("page", pageId) ? await loadPageAccess(ctx, actor, pageId) : null;
    if (!loaded) return cannotRead(c, ref, actor);
    const denial = readDenial(actor, loaded.access);
    if (denial) {
      if (denial.code === "gone") {
        return htmlPage(
          c,
          "Page deleted",
          `<h1>This page was deleted</h1><p>You can restore it within 30 days of deletion: <code>awiki restore ${pageId}</code>.</p>`,
          410,
        );
      }
      if (denial.code === "forbidden" && denial.reason === "password_required")
        return unlockForm(c, ref, pageId);
      return cannotRead(c, ref, actor);
    }

    let version: VersionsTable;
    try {
      version = await resolveVersion(
        ctx,
        loaded.page,
        m[2] === undefined ? undefined : parseVersionSelector(m[2]),
      );
    } catch (err) {
      if (err instanceof AwikiError) {
        return htmlPage(
          c,
          "Version not found",
          `<h1>Version not found</h1><p><a href="/p/${pageId}">Open the live version</a>.</p>`,
          404,
        );
      }
      throw err;
    }

    const shell = await loadAssets();
    if (!shell) {
      return htmlPage(
        c,
        "Reader not built",
        "<h1>The reader is not built</h1><p>Run <code>pnpm build</code>, then reload.</p>",
        503,
      );
    }
    return shellPage(c, deps, loaded.page, loaded.access, version, actor, shell);
  });

  app.post("/p/:page_id/unlock", async (c) => {
    const pageId = c.req.param("page_id");
    // Checked before anything echoes it back into HTML.
    if (!isId("page", pageId)) return cannotRead(c, pageId, c.get("auth").actor);
    const form = await c.req.parseBody();
    const rawRef = typeof form.ref === "string" ? form.ref : pageId;
    const ref = PAGE_REF.exec(rawRef)?.[1] === pageId ? rawRef : pageId;
    if (!sameOrigin(c, deps))
      return unlockForm(c, ref, pageId, "This form must be submitted from this site.");
    const password = typeof form.password === "string" ? form.password : "";
    if (password === "" || password.length > 1024)
      return unlockForm(c, ref, pageId, "Enter the page password.");
    try {
      await unlockPage(c, deps, unlockFailures, pageId, password);
    } catch (err) {
      if (err instanceof AwikiError && err.code === "rate_limited") {
        return unlockForm(
          c,
          ref,
          pageId,
          "Too many wrong passwords. Wait a few minutes and try again.",
          429,
        );
      }
      if (err instanceof AwikiError && err.code === "forbidden") {
        return unlockForm(c, ref, pageId, "Wrong password.", 401);
      }
      if (err instanceof AwikiError && err.code === "not_found")
        return cannotRead(c, ref, c.get("auth").actor);
      throw err;
    }
    return c.redirect(`/p/${ref}`, 303);
  });
}

async function shellPage(
  c: Context<AppEnv>,
  deps: AppDeps,
  page: PagesTable,
  access: PageAccess,
  version: VersionsTable,
  actor: Actor,
  shell: ShellAssets,
) {
  const ctx = readCtx(deps.db, deps.clock);
  const canShare = manageDenial(actor, access, "share") === null;
  const [space, author, owner] = await Promise.all([
    getSpace(ctx, page.space_id),
    getUser(ctx, version.author_id),
    canShare ? getUser(ctx, page.owner_id) : Promise.resolve(null),
  ]);
  const pass = mintPass(deps, ctx, actor, page, version);
  const input = {
    page: {
      id: page.id,
      title: version.title,
      address: space ? `awiki://${space.name}/${page.slug}` : null,
      visibility: page.visibility,
    },
    version: {
      id: version.id,
      number: version.number,
      created_at: version.created_at,
      author: author
        ? { handle: author.handle, display_name: author.display_name }
        : { handle: "unknown", display_name: "Unknown user" },
    },
    content_url: pass.url,
    display: displayOf(page),
    // Only for people who may change sharing (§8.2 share menu); others get a plain badge.
    share: canShare
      ? {
          link_edit: page.link_edit === 1,
          owner: owner
            ? { handle: owner.handle, display_name: owner.display_name }
            : { handle: "unknown", display_name: "Unknown user" },
        }
      : null,
  };
  const title = escapeHtml(version.title);
  // Link previews (§8.7): only public pages describe themselves.
  const og =
    page.visibility === "public"
      ? `<meta property="og:title" content="${title}"><meta property="og:type" content="article">`
      : "";
  const css = shell.css
    .map((f) => `<link rel="stylesheet" href="/_shell/${escapeHtml(f)}">`)
    .join("");
  c.header(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      `frame-src ${contentOrigin(deps.config)}`,
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; "),
  );
  c.header("X-Frame-Options", "DENY");
  // Not no-referrer: under it browsers send `Origin: null` on same-origin form
  // posts, and the forms' origin check would refuse every real submission.
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Content-Type-Options", "nosniff");
  // The pass inside expires; never cache the page.
  c.header("Cache-Control", "no-store");
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · agent-wiki</title>${og}${css}<script type="module" src="/_shell/${escapeHtml(shell.js)}"></script></head><body><div id="awiki-root"></div><script type="application/json" id="awiki-shell">${scriptJson(input)}</script></body></html>`,
  );
}
