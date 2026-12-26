/**
 * The reader on the app origin (§8.1, §8.2, §8.7):
 *
 * - `GET /p/:id[@n]` serves the shell page: hashed shell assets, the page data
 *   as JSON in `<script type="application/json" id="awiki-shell">`, and a pass
 *   URL for the sandboxed iframe on the content origin. Author HTML never
 *   reaches this origin (hard rule 7).
 * - `POST /p/:id/unlock` is the password form for password pages.
 * - `POST /p/:id/request-access` is the form on the not-found page (§12.10).
 * - `GET /_shell/assets/:file` serves the built shell.
 *
 * Only readers get the shell, so only readers see the title. Everyone else gets
 * the same neutral page whether or not the page exists (hard rule 9): sign-in
 * for anonymous visitors, a 404 with a form to ask for access for signed-in ones.
 */
import {
  type Actor,
  AwikiError,
  type CommentsMode,
  canComment,
  canEdit,
  canManage,
  canRequestAccess,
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
import { previewTags } from "../http/link-preview.js";
import { displayOf } from "../http/page-json.js";
import { parseVersionSelector, resolveVersion } from "../http/pages.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { askForAccess } from "../http/request-access.js";
import { requestAccessHtml, requestSentHtml } from "../http/request-access-page.js";
import { MAX_MESSAGE } from "../http/sharing-args.js";
import { ShellAssets } from "../http/shell-assets.js";
import { countPendingRequests } from "../store/access-requests.js";
import { getPageLinks } from "../store/page-links.js";
import { loadPageAccess } from "../store/pages.js";
import { getSpace } from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser } from "../store/users.js";
import { mintPass, unlockPage } from "./content-access.js";
import { homeRoutes } from "./home.js";
import { sameOrigin } from "./login-pages.js";

const PAGE_REF = /^(pg_[0-9a-hjkmnp-tv-z]{12})(?:@([^/]{1,64}))?$/;

export function readerRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  unlockFailures: FixedWindowLimiter,
  /** Access requests per user, shared with the API route. */
  requests: FixedWindowLimiter,
): void {
  const assets = new ShellAssets(deps.config.shellDir);

  homeRoutes(app, deps, (entry) => assets.entry(entry));

  app.get("/_shell/assets/:file", (c) => assets.serve(c.req.param("file")));

  /**
   * The neutral answer for anyone who can't read the page; never names it.
   * With a page id in the address, signed-in people can ask for access here,
   * and it looks the same whether or not there is such a page (D38).
   */
  const cannotRead = (c: Context<AppEnv>, ref: string, actor: Actor) => {
    if (actor.kind === "anonymous")
      return c.redirect(`/login?next=${encodeURIComponent(`/p/${ref}`)}`, 303);
    const pageId = PAGE_REF.exec(ref)?.[1];
    if (pageId && canRequestAccess(actor)) {
      return c.req.query("asked") === "1"
        ? htmlPage(c, "Request sent", requestSentHtml(ref), 404)
        : requestForm(c, ref, pageId);
    }
    return htmlPage(
      c,
      "Page not found",
      `<h1>Page not found</h1><p>There is no page here that you can read. If someone shared a link with you, ask them to share the page with your account.</p><p><a href="/">Go to your pages</a></p>`,
      404,
    );
  };

  const requestForm = (
    c: Context<AppEnv>,
    ref: string,
    pageId: string,
    state: { scope?: "read" | "edit"; message?: string; error?: string } = {},
    status: 400 | 403 | 404 | 429 = 404,
  ) =>
    htmlPage(c, "Page not found", requestAccessHtml(ref, pageId, state), status, {
      after: `<p class="hint">Agents: <code>awiki access request ${escapeHtml(pageId)} --message &lt;why&gt;</code></p>`,
    });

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

    const shell = await assets.entry();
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

  app.post("/p/:page_id/request-access", async (c) => {
    const pageId = c.req.param("page_id");
    const { actor } = c.get("auth");
    // Checked before anything echoes it back into HTML.
    if (!isId("page", pageId)) return cannotRead(c, pageId, actor);
    const form = await c.req.parseBody();
    const rawRef = typeof form.ref === "string" ? form.ref : pageId;
    const ref = PAGE_REF.exec(rawRef)?.[1] === pageId ? rawRef : pageId;
    const scope = form.scope === "edit" ? ("edit" as const) : ("read" as const);
    // Browsers send a textarea's line breaks as CRLF but count them as one character.
    const message =
      typeof form.message === "string" ? form.message.replace(/\r\n/g, "\n").trim() : "";
    const again = (error: string, status: 400 | 403 | 429) =>
      requestForm(c, ref, pageId, { scope, message, error }, status);
    if (!sameOrigin(c, deps)) return again("This form must be submitted from this site.", 403);
    if (actor.kind !== "user" || !canRequestAccess(actor)) return cannotRead(c, ref, actor);
    if (message.length > MAX_MESSAGE)
      return again(`Keep the message to ${MAX_MESSAGE} characters.`, 400);
    try {
      requests.check(actor.userId);
      requests.hit(actor.userId);
      await transaction(
        deps.db,
        (tx) => askForAccess(tx, actor, { pageId, scope, message: message || null }),
        deps.clock,
      );
    } catch (err) {
      if (err instanceof AwikiError && err.code === "rate_limited")
        return again("You've asked for a lot of pages. Wait an hour and try again.", 429);
      // They can open it already: approved in the meantime, say.
      if (err instanceof AwikiError && err.code === "conflict") return c.redirect(`/p/${ref}`, 303);
      throw err;
    }
    // The same address, so reloading it opens the page once someone approves.
    return c.redirect(`/p/${ref}?asked=1`, 303);
  });
}

async function shellPage(
  c: Context<AppEnv>,
  deps: AppDeps,
  page: PagesTable,
  access: PageAccess,
  version: VersionsTable,
  actor: Actor,
  shell: AppPageAssets,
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
  const links = await getPageLinks(ctx, page.id);
  const requests = canShare ? await countPendingRequests(ctx, page.id) : 0;
  const pass = mintPass(deps, ctx, actor, page, version);
  const input = {
    page: {
      id: page.id,
      title: version.title,
      address: space ? `awiki://${space.name}/${page.slug}` : null,
      visibility: page.visibility,
      links,
    },
    version: {
      id: version.id,
      number: version.number,
      kind: version.kind,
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
          requests,
          owner: owner
            ? { handle: owner.handle, display_name: owner.display_name }
            : { handle: "unknown", display_name: "Unknown user" },
        }
      : null,
  };
  const title = escapeHtml(version.title);
  // Link previews (§8.7): only public pages describe themselves.
  const og = page.visibility === "public" ? await previewTags(ctx, deps, page, version) : "";
  setAppPageHeaders(c, { frameSrc: contentOrigin(deps.config) });
  return c.html(appPageHtml({ title, assets: shell, inputId: "awiki-shell", input, head: og }));
}
