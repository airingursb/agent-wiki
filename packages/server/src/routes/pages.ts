/**
 * `/pages`, `/pages/:id`, `/pages/:id/restore`, `/resolve` (§7, §9, api/openapi.yaml › pages).
 */
import {
  API_PREFIX,
  AwikiError,
  canCreateIn,
  isId,
  linkUrl,
  parsePageLinks,
  parseSelector,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import { hashPassword } from "../auth/password.js";
import type { PagesTable } from "../db/schema.js";
import { requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { DISPLAY_DEFAULTS, displayOf, pageJson, versionJson } from "../http/page-json.js";
import { loadPage, notFound, parseVersionSelector, resolveVersion } from "../http/pages.js";
import {
  parseCreate,
  parsePassword,
  parseSlug,
  parseVisibility,
  writerOf,
} from "../http/publish-body.js";
import { appBody, createPage, storeBody } from "../publish.js";
import type { Ctx } from "../store/context.js";
import { appendEvent } from "../store/events.js";
import { addToFolder } from "../store/folders.js";
import { setPageLinks } from "../store/page-links.js";
import {
  findPageBySlug,
  listReadablePages,
  loadPageAccess,
  movePage,
  restorePage,
  softDeletePage,
  updatePageSettings,
} from "../store/pages.js";
import { getPersonalSpace, getSpaceByName, spaceRole } from "../store/spaces.js";
import { readCtx } from "../store/tx.js";
import { getUserByHandle } from "../store/users.js";
import { assertCanChange, visibleFolder } from "./folders.js";

/** Request bodies are JSON with a ≤ 10 MiB `content`; anything far larger is refused unread. */
export const MAX_REQUEST_BYTES = 12 * 1024 * 1024;

export async function rawJson(c: Context): Promise<{ raw: string; body: Record<string, unknown> }> {
  const length = Number(c.req.header("Content-Length") ?? "0");
  if (length > MAX_REQUEST_BYTES) {
    throw new AwikiError("payload_too_large", "The request body is too large.", {
      details: { limit: MAX_REQUEST_BYTES, size: length },
    });
  }
  const raw = await c.req.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new AwikiError("invalid_argument", "The body is not valid JSON.", {
      details: { field: "body", reason: "invalid" },
    });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AwikiError("invalid_argument", "The body must be a JSON object.", {
      details: { field: "body", reason: "invalid" },
    });
  }
  return { raw, body: body as Record<string, unknown> };
}

const KINDS = ["html", "md", "slides", "app"] as const;

export function pageRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** Page + live version JSON for an actor, re-reading access (e.g. after a write). */
  async function pageAndAccess(ctx: Ctx, c: Context<AppEnv>, page: PagesTable) {
    const actor = c.get("auth").actor;
    const loaded = await loadPageAccess(ctx, actor, page.id);
    if (!loaded) throw notFound(page.id);
    return { json: await pageJson(ctx, deps.config, actor, loaded.page, loaded.access), loaded };
  }

  /** `?name=true|false`; anything else is `invalid_argument`. */
  const flagQuery = (c: Context<AppEnv>, name: string): boolean => {
    const v = c.req.query(name);
    if (v === undefined || v === "false") return false;
    if (v === "true") return true;
    throw new AwikiError("invalid_argument", `\`${name}\` must be true or false.`, {
      details: { field: name, reason: "invalid" },
    });
  };

  app.get(`${P}/pages`, async (c) => {
    const actor = c.get("auth").actor;
    const { limit, cursor } = pageQuery<{ u: number; i: string }>(c);
    const ctx = read();
    const shared = flagQuery(c, "shared");
    const trash = flagQuery(c, "trash");
    // Both are about the signed-in user's own pages (D34).
    if ((shared || trash) && actor.kind !== "user") return c.json({ items: [], next_cursor: null });
    const kind = c.req.query("kind");
    if (kind !== undefined && !(KINDS as readonly string[]).includes(kind)) {
      throw new AwikiError("invalid_argument", "`kind` must be html, md, slides or app.", {
        details: { field: "kind", reason: "invalid" },
      });
    }
    const q = c.req.query("q");
    if (q !== undefined && q.length > 200) {
      throw new AwikiError("invalid_argument", "`q` is at most 200 characters.", {
        details: { field: "q", reason: "invalid" },
      });
    }
    const link = c.req.query("link");
    const linked = link === undefined ? undefined : linkUrl(link);
    let spaceId: string | undefined;
    const spaceName = c.req.query("space");
    if (spaceName !== undefined) {
      const space = await getSpaceByName(ctx, spaceName);
      // An unknown space lists nothing, like a space with nothing readable in it.
      if (!space) return c.json({ items: [], next_cursor: null });
      spaceId = space.id;
    }
    let ownerId: string | undefined;
    const owner = c.req.query("owner");
    if (owner !== undefined) {
      if (owner === "me") {
        if (actor.kind !== "user") return c.json({ items: [], next_cursor: null });
        ownerId = actor.userId;
      } else {
        const u = await getUserByHandle(ctx, owner);
        if (!u) return c.json({ items: [], next_cursor: null });
        ownerId = u.id;
      }
    }
    let folderId: string | undefined;
    const folder = c.req.query("folder");
    if (folder !== undefined) {
      if (!isId("folder", folder)) {
        throw new AwikiError("invalid_argument", "`folder` must be a folder id (fd_…).", {
          details: { field: "folder", reason: "pattern" },
        });
      }
      // A folder the caller can't see lists nothing, like an unknown space.
      const seen = await visibleFolder(ctx, actor, folder).catch(() => null);
      if (!seen) return c.json({ items: [], next_cursor: null });
      folderId = folder;
    }
    const rows = await listReadablePages(ctx, actor, {
      limit,
      ...(spaceId ? { spaceId } : {}),
      ...(folderId ? { folderId } : {}),
      ...(ownerId ? { ownerId } : {}),
      ...(kind ? { kind: kind as PagesTable["kind"] } : {}),
      ...(q ? { q } : {}),
      ...(linked ? { linkUrl: linked } : {}),
      ...(shared && actor.kind === "user" ? { sharedWith: actor.userId } : {}),
      ...(trash ? { trash: true } : {}),
      ...(cursor ? { after: { at: cursor.u, id: cursor.i } } : {}),
    });
    const page = rows.slice(0, limit);
    const items = [];
    for (const row of page) {
      const loaded = await loadPageAccess(ctx, actor, row.id);
      if (loaded) items.push(await pageJson(ctx, deps.config, actor, loaded.page, loaded.access));
    }
    const last = page[page.length - 1];
    return c.json({
      items,
      next_cursor:
        rows.length > limit && last
          ? encodeCursor({ u: (trash ? last.deleted_at : last.updated_at) ?? 0, i: last.id })
          : null,
    });
  });

  app.post(`${P}/pages`, async (c) => {
    const auth = requireUser(c);
    const { raw, body } = await rawJson(c);
    const input = parseCreate(body);
    const ctx = read();
    const space = input.spaceName
      ? await getSpaceByName(ctx, input.spaceName)
      : await getPersonalSpace(ctx, auth.user.id);
    if (!space) {
      throw new AwikiError("not_found", `No space named ${input.spaceName}.`, {
        hint: "List your spaces with `awiki space list`.",
      });
    }
    if (input.manifest) {
      const o = { userId: auth.user.id, pageId: null };
      Object.assign(input, await appBody(ctx, deps.blobs, deps.config, o, input.manifest));
    }
    const stored = await storeBody(deps.blobs, input.content);
    const writer = writerOf(auth, input.provenance);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: "POST /pages", rawBody: raw },
      async (tx) => {
        // Check the folder first, so a bad one fails before anything is written.
        const target = input.folderId ? await visibleFolder(tx, auth.actor, input.folderId) : null;
        if (target) assertCanChange(auth.actor, target.space, target.access);
        const out = await createPage(tx, writer, { ...input, space }, stored);
        if (target) await addToFolder(tx, target.folder.id, out.page.id, auth.user.id);
        const { json, loaded } = await pageAndAccess(tx, c, out.page);
        return {
          status: 201,
          body: {
            page: json,
            version: await versionJson(tx, out.version, {
              actor: auth.actor,
              access: loaded.access,
            }),
            unchanged: false,
            ...(out.missingAssets.length > 0 ? { missing_assets: out.missingAssets } : {}),
          },
        };
      },
    );
  });

  app.get(`${P}/pages/:page_id`, async (c) => {
    const ctx = read();
    const actor = c.get("auth").actor;
    const { page, access } = await loadPage(ctx, actor, c.req.param("page_id"), "read");
    const raw = c.req.query("version");
    const version = await resolveVersion(
      ctx,
      page,
      raw === undefined ? undefined : parseVersionSelector(raw),
    );
    c.header(
      "Cache-Control",
      raw === undefined ? "no-store" : "private, max-age=31536000, immutable",
    );
    return c.json({
      page: await pageJson(ctx, deps.config, actor, page, access),
      version: await versionJson(ctx, version, { actor, access }),
    });
  });

  app.patch(`${P}/pages/:page_id`, async (c) => {
    const auth = requireUser(c);
    const pageId = c.req.param("page_id");
    const { raw, body } = await rawJson(c);
    const known = ["slug", "space", "visibility", "password", "link_edit", "display", "links"];
    const keys = Object.keys(body);
    const unknown = keys.filter((k) => !known.includes(k));
    if (keys.length === 0 || unknown.length > 0) {
      throw new AwikiError(
        "invalid_argument",
        unknown.length ? `Unknown field: ${unknown.join(", ")}.` : "Nothing to change.",
        {
          hint: `Send one or more of: ${known.join(", ")}.`,
          details: { field: unknown[0] ?? "body", reason: unknown.length ? "unknown" : "missing" },
        },
      );
    }
    const slug = parseSlug(body.slug);
    const spaceName = parseSlug(body.space, "space");
    const visibility = parseVisibility(body.visibility);
    const password = parsePassword(body.password);
    if (body.link_edit !== undefined && typeof body.link_edit !== "boolean") {
      throw new AwikiError("invalid_argument", "`link_edit` must be a boolean.", {
        details: { field: "link_edit", reason: "invalid" },
      });
    }
    const display = parseDisplayPatch(body.display);
    const links = body.links === undefined ? undefined : parsePageLinks(body.links);
    const sharing =
      visibility !== undefined || password !== undefined || body.link_edit !== undefined;
    const moving = slug !== undefined || spaceName !== undefined;
    const need = sharing || moving ? "manage" : "edit";

    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `PATCH /pages/${pageId}`, rawBody: raw },
      async (tx) => {
        let { page } = await loadPage(tx, auth.actor, pageId, need, {
          action: sharing ? "share" : "settings",
        });
        if (sharing && moving)
          await loadPage(tx, auth.actor, pageId, "manage", { action: "settings" });
        const changed: string[] = [];
        if (moving) {
          const target = spaceName !== undefined ? await getSpaceByName(tx, spaceName) : undefined;
          if (spaceName !== undefined && !target) {
            throw new AwikiError("not_found", `No space named ${spaceName}.`, {
              hint: "List your spaces with `awiki space list`.",
            });
          }
          if (target && target.id !== page.space_id) {
            const role = await spaceRole(tx, target, auth.user.id);
            if (
              !canCreateIn(auth.actor, {
                id: target.id,
                kind: target.kind,
                ownerId: target.owner_id,
                role,
              })
            ) {
              throw new AwikiError("forbidden", `You can't move pages into ${target.name}.`, {
                hint: "You need to be an editor or admin of the target space.",
                details: { need: "write" },
              });
            }
          }
          page = await movePage(tx, page, {
            spaceId: target?.id ?? page.space_id,
            slug: slug ?? page.slug,
          });
          changed.push(
            ...(slug !== undefined ? ["slug"] : []),
            ...(spaceName !== undefined ? ["space"] : []),
          );
        }
        if (sharing) {
          const nextVisibility = visibility ?? page.visibility;
          let passwordHash = page.password_hash;
          if (password !== undefined) passwordHash = await hashPassword(password);
          if (nextVisibility !== "password") {
            if (password !== undefined) {
              throw new AwikiError(
                "invalid_argument",
                "`password` is only for visibility `password`.",
                {
                  details: { field: "password", reason: "visibility" },
                },
              );
            }
            passwordHash = null; // I4: leaving password clears it
          }
          page = await updatePageSettings(tx, page, {
            visibility: nextVisibility,
            password_hash: passwordHash,
            ...(body.link_edit !== undefined ? { link_edit: body.link_edit ? 1 : 0 } : {}),
          });
          changed.push(
            ...(visibility !== undefined ? ["visibility"] : []),
            ...(password !== undefined ? ["password"] : []),
            ...(body.link_edit !== undefined ? ["link_edit"] : []),
          );
        }
        if (display) {
          page = await updatePageSettings(tx, page, {
            display: JSON.stringify({ ...displayOf(page), ...display }),
          });
          changed.push("display");
        }
        if (links) {
          await setPageLinks(tx, page.id, links, auth.user.id);
          page = await updatePageSettings(tx, page, {});
          changed.push("links");
        }
        await appendEvent(tx, {
          type: "page.updated",
          pageId: page.id,
          actorId: auth.user.id,
          payload: { page: page.id, changed },
        });
        return { status: 200, body: (await pageAndAccess(tx, c, page)).json };
      },
    );
  });

  app.delete(`${P}/pages/:page_id`, async (c) => {
    const auth = requireUser(c);
    const pageId = c.req.param("page_id");
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `DELETE /pages/${pageId}`, rawBody: "" },
      async (tx) => {
        const { page } = await loadPage(tx, auth.actor, pageId, "manage");
        const deleted = await softDeletePage(tx, page);
        await appendEvent(tx, {
          type: "page.deleted",
          pageId: page.id,
          actorId: auth.user.id,
          payload: { page: page.id },
        });
        const loaded = await loadPageAccess(tx, auth.actor, page.id);
        if (!loaded) throw notFound(page.id);
        return {
          status: 200,
          body: await pageJson(tx, deps.config, auth.actor, deleted, loaded.access),
        };
      },
    );
  });

  app.post(`${P}/pages/:page_id/restore`, async (c) => {
    const auth = requireUser(c);
    const pageId = c.req.param("page_id");
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /pages/${pageId}/restore`, rawBody: "" },
      async (tx) => {
        const { page } = await loadPage(tx, auth.actor, pageId, "manage", { allowDeleted: true });
        const restored = await restorePage(tx, page);
        if (page.deleted_at !== null) {
          await appendEvent(tx, {
            type: "page.restored",
            pageId: page.id,
            actorId: auth.user.id,
            payload: { page: page.id },
          });
        }
        return { status: 200, body: (await pageAndAccess(tx, c, restored)).json };
      },
    );
  });

  app.get(`${P}/resolve`, async (c) => {
    const ref = c.req.query("ref");
    if (ref === undefined || ref === "" || ref.length > 2048) {
      throw new AwikiError("invalid_argument", "`ref` is required.", {
        details: { field: "ref", reason: "missing" },
      });
    }
    let sel: ReturnType<typeof parseSelector>;
    try {
      sel = parseSelector(ref);
    } catch (err) {
      if (err instanceof AwikiError) throw err;
      throw new AwikiError("invalid_argument", `"${ref}" is not a page selector.`, {
        details: { field: "ref", reason: "pattern" },
      });
    }
    if (sel.kind === "file") {
      throw new AwikiError(
        "invalid_argument",
        "Local files are resolved by the CLI through its bindings.",
        {
          hint: "Pass the page id, awiki:// address or /p/ URL instead.",
          next: [`awiki resolve ${ref}`],
          details: { field: "ref", reason: "file" },
        },
      );
    }
    const ctx = read();
    const actor = c.get("auth").actor;
    let pageId: string;
    let viaAlias = false;
    if (sel.kind === "address") {
      const space = await getSpaceByName(ctx, sel.space);
      const found = space ? await findPageBySlug(ctx, space.id, sel.slug) : null;
      if (!found) throw notFound(`awiki://${sel.space}/${sel.slug}`);
      pageId = found.page.id;
      viaAlias = found.viaAlias;
    } else {
      pageId = sel.id;
    }
    const { page, access } = await loadPage(ctx, actor, pageId, "read");
    const version = await resolveVersion(ctx, page, sel.version);
    return c.json({
      page: await pageJson(ctx, deps.config, actor, page, access),
      version: { id: version.id, number: version.number },
      via_alias: viaAlias,
    });
  });
}

const DISPLAY_VALUES: Record<string, readonly string[]> = {
  header: ["full", "float", "none"],
  toc: ["auto", "on", "off"],
  comments: ["on", "readonly", "off"],
  present: ["auto", "on", "off"],
  meta: ["on", "off"],
};

function parseDisplayPatch(v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v) || Object.keys(v).length === 0) {
    throw new AwikiError(
      "invalid_argument",
      "`display` must be an object with at least one setting.",
      {
        details: { field: "display", reason: "invalid" },
      },
    );
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const allowed = DISPLAY_VALUES[k];
    if (!allowed || typeof val !== "string" || !allowed.includes(val)) {
      throw new AwikiError(
        "invalid_argument",
        `display.${k} must be one of ${(allowed ?? []).join(", ") || "(unknown setting)"}.`,
        {
          hint: `Settings: ${Object.keys(DISPLAY_DEFAULTS).join(", ")}.`,
          details: { field: `display.${k}`, reason: "invalid" },
        },
      );
    }
    out[k] = val;
  }
  return out;
}
