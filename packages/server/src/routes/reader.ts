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
  type CommentsMode,
  canComment,
  canEdit,
  canManage,
  isId,
  manageDenial,
  type PageAccess,
  readDenial,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import { contentOrigin } from "../config.js";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import { type AppPageAssets, appPageHtml, setAppPageHeaders } from "../http/app-page.js";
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
import { homeRoutes } from "./home.js";
import { sameOrigin } from "./login-pages.js";

const DEFAULT_SHELL_DIR = fileURLToPath(new URL("../../../reader/dist/shell", import.meta.url));
const SHELL_ENTRY = "src/shell/main.tsx";
const PAGE_REF = /^(pg_[0-9a-hjkmnp-tv-z]{12})(?:@([^/]{1,64}))?$/;
const ASSET = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(js|css|map)$/;

type ShellAssets = AppPageAssets;

/**
 * The stylesheets an entry needs: its own and those of every chunk it imports.
 * Vite moves CSS shared by two entries (home.css) into the shared chunk.
 */
export function cssOf(
  m: Record<string, { css?: string[]; imports?: string[] }>,
  entry: string,
): string[] {
  const css: string[] = [];
  const seen = new Set<string>();
  const walk = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = m[key];
    for (const i of chunk?.imports ?? []) walk(i);
    for (const c of chunk?.css ?? []) if (!css.includes(c)) css.push(c);
  };
  walk(entry);
  return css;
}

export function readerRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  unlockFailures: FixedWindowLimiter,
): void {
  const shellDir = deps.config.shellDir ?? DEFAULT_SHELL_DIR;
  type Manifest = Record<string, { file?: string; css?: string[]; imports?: string[] }>;
  let manifest: Promise<Manifest | null> | undefined;
  /** The built files of one Vite entry (`src/shell/main.tsx`, `src/home/main.tsx`). */
  const loadAssets = async (entry: string = SHELL_ENTRY): Promise<ShellAssets | null> => {
    manifest ??= readFile(join(shellDir, ".vite", "manifest.json"), "utf8")
      .then((text) => JSON.parse(text) as Manifest)
      .catch(() => null);
    const m = await manifest;
    // Don't remember a missing build: after `pnpm build` the next request finds it.
    if (!m) manifest = undefined;
    const found = m?.[entry];
    return m && found?.file ? { js: found.file, css: cssOf(m, entry) } : null;
  };

  homeRoutes(app, deps, loadAssets);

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
      `<h1>Page not found</h1><p>There is no page here that you can read. If someone shared a link with you, ask them to share the page with your account.</p><p><a href="/">Go to your pages</a></p>`,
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
      `<h1>This page is password-protected</h1><p>Ask whoever shared it for the password.</p><form method="post" action="/p/${escapeHtml(pageId)}/unlock"><input type="hidden" name="ref" value="${escapeHtml(ref)}"><div class="field"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required autofocus${error ? ' aria-invalid="true" aria-describedby="password-err"' : ""}>${error ? `<span class="field-err" id="password-err" role="alert">${escapeHtml(error)}</span>` : ""}</div><button type="submit" class="btn">Open page</button></form>`,
      status,
      {
        after: `<p class="hint">Agents: <code>awiki get ${escapeHtml(pageId)} --password &lt;password&gt;</code></p>`,
      },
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
  const display = displayOf(page);
  const [space, author, owner, me] = await Promise.all([
    getSpace(ctx, page.space_id),
    getUser(ctx, version.author_id),
    canShare ? getUser(ctx, page.owner_id) : Promise.resolve(null),
    actor.kind === "user" ? getUser(ctx, actor.userId) : Promise.resolve(undefined),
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
    display,
    // What the comments panel may offer (D32); the server re-checks every write.
    viewer: {
      me: me ? { handle: me.handle, display_name: me.display_name } : null,
      can_comment: canComment(actor, access, display.comments as CommentsMode),
      can_edit: canEdit(actor, access),
      can_manage: canManage(actor, access),
    },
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
  setAppPageHeaders(c, { frameSrc: contentOrigin(deps.config) });
  return c.html(appPageHtml({ title, assets: shell, inputId: "awiki-shell", input, head: og }));
}
