/** `/pages/:id/versions`, `/content`, `/rendition`, `/diff` (§7.3, §8.1, §13.1). */
import { API_PREFIX, AwikiError, extractSection, unifiedDiff } from "@awiki/core";
import type { Hono } from "hono";
import type { VersionsTable } from "../db/schema.js";
import { requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { pageJson, versionJson } from "../http/page-json.js";
import { loadPage, notFound, parseVersionSelector, resolveVersion } from "../http/pages.js";
import { parseUpdate, writerOf } from "../http/publish-body.js";
import { appBody, publishVersion, storeBody } from "../publish.js";
import { RENDERER, readRendition } from "../rendition.js";
import { loadPageAccess } from "../store/pages.js";
import { readCtx } from "../store/tx.js";
import { listVersions } from "../store/versions.js";
import { rawJson } from "./pages.js";

export function versionRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  async function bodyText(v: VersionsTable): Promise<string> {
    const bytes = await deps.blobs.get(v.body_sha256);
    if (!bytes) {
      throw new AwikiError(
        "unavailable",
        "The body of this version is missing from the blob store.",
        {
          hint: "An operator should check the blob store (`awiki server verify`).",
        },
      );
    }
    return new TextDecoder().decode(bytes);
  }

  app.get(`${P}/pages/:page_id/versions`, async (c) => {
    const ctx = read();
    const actor = c.get("auth").actor;
    const { page, access } = await loadPage(ctx, actor, c.req.param("page_id"), "read");
    const { limit, cursor } = pageQuery<{ n: number }>(c);
    const rows = await listVersions(ctx, page.id, {
      limit,
      ...(cursor ? { before: cursor.n } : {}),
    });
    const items = await Promise.all(
      rows.slice(0, limit).map((v) => versionJson(ctx, v, { actor, access })),
    );
    const last = rows[limit - 1];
    return c.json({
      items,
      next_cursor: rows.length > limit && last ? encodeCursor({ n: last.number }) : null,
    });
  });

  app.post(`${P}/pages/:page_id/versions`, async (c) => {
    const auth = requireUser(c);
    const pageId = c.req.param("page_id");
    const { raw, body } = await rawJson(c);
    const input = parseUpdate(body);
    if (input.manifest) {
      // Before looking at which files the page already has.
      const { page } = await loadPage(read(), auth.actor, pageId, "edit");
      const o = { userId: auth.user.id, pageId: page.id };
      Object.assign(input, await appBody(read(), deps.blobs, deps.config, o, input.manifest));
    }
    const stored = await storeBody(deps.blobs, input.content);
    const writer = writerOf(auth, input.provenance);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /pages/${pageId}/versions`, rawBody: raw },
      async (tx) => {
        const out = await publishVersion(tx, writer, pageId, input, stored);
        const loaded = await loadPageAccess(tx, auth.actor, out.page.id);
        if (!loaded) throw notFound(pageId);
        return {
          status: out.unchanged ? 200 : 201,
          body: {
            page: await pageJson(tx, deps.config, auth.actor, loaded.page, loaded.access),
            version: await versionJson(tx, out.version, {
              actor: auth.actor,
              access: loaded.access,
            }),
            unchanged: out.unchanged,
            ...(out.missingAssets.length > 0 ? { missing_assets: out.missingAssets } : {}),
          },
        };
      },
    );
  });

  app.get(`${P}/pages/:page_id/content`, async (c) => {
    const ctx = read();
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id"), "read");
    const raw = c.req.query("version");
    const v = await resolveVersion(
      ctx,
      page,
      raw === undefined ? undefined : parseVersionSelector(raw),
    );
    const bytes = await deps.blobs.get(v.body_sha256);
    if (!bytes)
      throw new AwikiError(
        "unavailable",
        "The body of this version is missing from the blob store.",
      );
    // Data, never rendered on the app origin (hard rule 7).
    const [type, ext] =
      v.kind === "md"
        ? ["text/markdown", "md"]
        : v.kind === "app"
          ? ["application/json", "json"]
          : ["text/html", "html"];
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: {
        "Content-Type": `${type}; charset=utf-8`,
        "Content-Disposition": `attachment; filename="${page.slug}.${ext}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Awiki-Version": v.id,
        "X-Awiki-Version-Number": String(v.number),
        ETag: `"${v.body_sha256}"`,
        "Cache-Control": raw === undefined ? "no-store" : "private, max-age=31536000, immutable",
        "X-Request-Id": c.get("requestId"),
      },
    });
  });

  app.get(`${P}/pages/:page_id/rendition`, async (c) => {
    const ctx = read();
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id"), "read");
    const raw = c.req.query("version");
    const v = await resolveVersion(
      ctx,
      page,
      raw === undefined ? undefined : parseVersionSelector(raw),
    );
    const format = c.req.query("format") ?? "full";
    if (!["full", "data", "checks"].includes(format)) {
      throw new AwikiError("invalid_argument", "`format` must be full, data or checks.", {
        details: { field: "format", reason: "invalid" },
      });
    }
    const section = c.req.query("section");
    if (section !== undefined && (section === "" || section.length > 500)) {
      throw new AwikiError("invalid_argument", "`section` must be 1–500 characters.", {
        details: { field: "section", reason: "invalid" },
      });
    }
    // The render job's stored copy, or computed now until it has run (D42).
    const r = await readRendition(ctx, deps.blobs, v);
    let markdown = r.markdown;
    if (section !== undefined) {
      const part = extractSection(markdown, section);
      if (part === null) {
        throw new AwikiError("not_found", `No section "${section}" in ${page.id} v${v.number}.`, {
          hint: "Read the page without --section to see its headings.",
          next: [`awiki read ${page.id}`],
        });
      }
      markdown = part;
    }
    return c.json({
      version: { id: v.id, number: v.number },
      title: r.title,
      markdown: format === "full" ? markdown : "",
      data: format === "checks" ? [] : r.data,
      checks: format === "data" ? [] : r.checks,
      renderer: RENDERER,
    });
  });

  app.get(`${P}/pages/:page_id/diff`, async (c) => {
    const ctx = read();
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id"), "read");
    const fromRaw = c.req.query("from");
    if (fromRaw === undefined) {
      throw new AwikiError("invalid_argument", "`from` is required.", {
        details: { field: "from", reason: "missing" },
      });
    }
    const toRaw = c.req.query("to");
    const mode = c.req.query("mode") ?? "text";
    if (mode !== "text" && mode !== "markdown") {
      throw new AwikiError("invalid_argument", "`mode` must be text or markdown.", {
        details: { field: "mode", reason: "invalid" },
      });
    }
    const from = await resolveVersion(ctx, page, parseVersionSelector(fromRaw, "from"));
    const to = await resolveVersion(
      ctx,
      page,
      toRaw === undefined ? undefined : parseVersionSelector(toRaw, "to"),
    );
    const text = async (v: VersionsTable) =>
      mode === "text" ? bodyText(v) : (await readRendition(ctx, deps.blobs, v)).markdown;
    const [a, b] = await Promise.all([text(from), text(to)]);
    const unified = unifiedDiff(a, b, {
      fromLabel: `${page.id}@${from.number}`,
      toLabel: `${page.id}@${to.number}`,
    });
    return c.json({
      from: { id: from.id, number: from.number },
      to: { id: to.id, number: to.number },
      mode,
      identical: unified === "",
      unified,
    });
  });
}
