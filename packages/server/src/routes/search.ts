/** `GET /search`, `GET /pages/:id/related` (§13.3, §13.4, D39, api/openapi.yaml › search). */
import { type Actor, API_PREFIX, AwikiError, isId, queryTerms } from "@awiki/core";
import type { Context, Hono } from "hono";
import type { PagesTable } from "../db/schema.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { pageJson } from "../http/page-json.js";
import { loadPage } from "../http/pages.js";
import {
  type Group,
  type SearchScope,
  searching,
  searchPages,
  sectionHits,
  similarPages,
} from "../search/query.js";
import { relatedPages } from "../search/related.js";
import type { Ctx } from "../store/context.js";
import { listFolders } from "../store/folders.js";
import { loadPageAccess } from "../store/pages.js";
import { getSpaceByName } from "../store/spaces.js";
import { readCtx } from "../store/tx.js";
import { getUserByHandle } from "../store/users.js";
import { getVersion } from "../store/versions.js";
import { visibleFolder } from "./folders.js";

const KINDS = ["html", "md", "slides", "app"];
const NOTHING = { items: [], more: false };

function invalid(field: string, message: string): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason: "invalid" } });
}

/** `?limit=` for lists that end at 50 (no cursor). */
export function smallLimit(c: Context<AppEnv>): number {
  const raw = c.req.query("limit");
  if (raw === undefined) return 10;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    throw invalid("limit", "`limit` must be a whole number from 1 to 50.");
  }
  return n;
}

export function searchRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  app.get(`${API_PREFIX}/search`, async (c) => {
    const actor = c.get("auth").actor;
    const query = c.req.query("q") ?? "";
    if (query.trim() === "" || query.length > 200) {
      throw invalid("q", "`q` must be 1–200 characters.");
    }
    const limit = smallLimit(c);
    const ctx = readCtx(deps.db, deps.clock);
    const scope = await parseScope(ctx, actor, c);
    if (!scope) {
      const semantic = deps.vectors ? NOTHING : null;
      return c.json({ query, title: NOTHING, body: NOTHING, semantic });
    }
    // Asks the embeddings server, so it runs next to the database work, not in its transaction.
    const similar = deps.vectors
      ? similarPages(ctx, actor, deps.vectors, { query, scope })
      : Promise.resolve(null);
    const found = await searching(deps.db, deps.clock, (tx) =>
      searchPages(tx, actor, { query, terms: queryTerms(query), scope, limit }),
    );
    const group = async (g: Group) => {
      const items = [];
      for (const hit of g.hits) {
        // Loaded again through the one read path: access may have changed since the query.
        const loaded = await loadPageAccess(ctx, actor, hit.pageId);
        const page =
          loaded && (await pageJson(ctx, deps.config, actor, loaded.page, loaded.access));
        const version = await getVersion(ctx, hit.versionId);
        if (!page?.permissions.read || !version) continue;
        items.push({
          page,
          version: { id: version.id, number: version.number },
          heading: hit.heading,
          snippet: hit.snippet,
        });
      }
      return { items, more: g.more };
    };
    const shown = new Set([...found.title.hits, ...found.body.hits].map((h) => h.pageId));
    const rest = (await similar)?.filter((h) => !shown.has(h.pageId));
    return c.json({
      query,
      title: await group(found.title),
      body: await group(found.body),
      semantic: rest
        ? await group({
            hits: await sectionHits(ctx, rest.slice(0, limit)),
            more: rest.length > limit,
          })
        : null,
    });
  });

  app.get(`${API_PREFIX}/pages/:page_id/related`, async (c) => {
    const actor = c.get("auth").actor;
    const ctx = readCtx(deps.db, deps.clock);
    const { page } = await loadPage(ctx, actor, c.req.param("page_id"), "read");
    const limit = smallLimit(c);
    const found = await searching(deps.db, deps.clock, (tx) =>
      relatedPages(tx, actor, page, {
        limit,
        ...(deps.vectors ? { vectors: deps.vectors } : {}),
        canSeeFolder: (id) =>
          visibleFolder(tx, actor, id).then(
            () => true,
            () => false,
          ),
      }),
    );
    const items = [];
    for (const r of found) {
      const loaded = await loadPageAccess(ctx, actor, r.pageId);
      const json = loaded && (await pageJson(ctx, deps.config, actor, loaded.page, loaded.access));
      if (json?.permissions.read) items.push({ page: json, score: r.score, reasons: r.reasons });
    }
    return c.json({ items });
  });
}

/** The filters, or null when one names something the actor can't see: that matches nothing. */
async function parseScope(ctx: Ctx, actor: Actor, c: Context<AppEnv>): Promise<SearchScope | null> {
  const scope: SearchScope = {};
  const kind = c.req.query("kind");
  if (kind !== undefined) {
    if (!KINDS.includes(kind)) throw invalid("kind", "`kind` must be html, md, slides or app.");
    scope.kind = kind as PagesTable["kind"];
  }
  const after = c.req.query("updated_after");
  if (after !== undefined) {
    if (!/^\d{1,15}$/.test(after)) {
      throw invalid("updated_after", "`updated_after` must be a time in milliseconds.");
    }
    scope.updatedAfter = Number(after);
  }
  const folder = c.req.query("folder");
  if (folder !== undefined && !isId("folder", folder)) {
    throw invalid("folder", "`folder` must be a folder id (fd_…).");
  }
  const space = c.req.query("space");
  if (space !== undefined) {
    const row = await getSpaceByName(ctx, space);
    if (!row) return null;
    scope.spaceId = row.id;
  }
  const owner = c.req.query("owner");
  if (owner !== undefined) {
    if (owner === "me") {
      if (actor.kind !== "user") return null;
      scope.ownerId = actor.userId;
    } else {
      const user = await getUserByHandle(ctx, owner);
      if (!user) return null;
      scope.ownerId = user.id;
    }
  }
  if (folder !== undefined) {
    const seen = await visibleFolder(ctx, actor, folder).catch(() => null);
    if (!seen) return null;
    const all = await listFolders(ctx, seen.space.id);
    const top = all.find((f) => f.id === folder)?.path ?? "";
    scope.folderIds = all
      .filter((f) => f.id === folder || f.path.startsWith(`${top}/`))
      .map((f) => f.id);
  }
  return scope;
}
