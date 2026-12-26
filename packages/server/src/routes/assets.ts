/** `/assets`, `/assets/:id`, `/assets/:id/content`, `/pages/:id/assets` (§14.1, D44). */
import { API_PREFIX, AwikiError, assetUrl, editDenial, isId } from "@awiki/core";
import type { Context, Hono } from "hono";
import { sha256Hex } from "../blobs/index.js";
import type { AssetsTable } from "../db/schema.js";
import { requireScope, requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { denialError, loadPage } from "../http/pages.js";
import { userRef } from "../http/serialize.js";
import { isRaster, sniffMime } from "../http/sniff.js";
import { lockSpace, overQuota, spaceBytes, spaceQuota } from "../http/space-quota.js";
import { readUpload } from "../http/upload.js";
import {
  type AssetCursor,
  canReadAsset,
  canReadPage,
  findSameAsset,
  getAsset,
  insertAsset,
  listAssets,
  pagesShowing,
  softDeleteAsset,
  versionsUsing,
} from "../store/assets.js";
import { recordBlob } from "../store/blobs.js";
import type { Ctx } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";
import { getPersonalSpace, getSpace } from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser } from "../store/users.js";

/** 50 MiB (D18). */
export const MAX_ASSET_BYTES = 50 * 1024 * 1024;
const MAX_USED_VERSIONS = 20;

function assetNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No asset ${id} that you can read.`, {
    hint: "Check the id. An asset can be read by whoever can read its page.",
    next: ["awiki asset ls"],
  });
}

function invalid(field: string, message: string): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason: "invalid" } });
}

async function assetJson(ctx: Ctx, a: AssetsTable) {
  const owner = await getUser(ctx, a.owner_id);
  return {
    id: a.id,
    url: assetUrl(a.id),
    page_id: a.page_id,
    filename: a.filename,
    alt: a.alt,
    mime: a.mime,
    size: a.size,
    sha256: a.sha256,
    owner: owner
      ? userRef(owner)
      : { id: a.owner_id, handle: "unknown", display_name: "Unknown user" },
    created_at: a.created_at,
  };
}

function filenameOf(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  // Control characters would break headers and terminals.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
  const name = (raw.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name === "" || name.length > 200)
    throw invalid("filename", "`filename` must be 1–200 characters.");
  return name;
}

export function assetRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** The asset, or the same 404 whether it is missing, deleted or not the caller's to read. */
  async function readable(c: Context<AppEnv>, ctx: Ctx): Promise<AssetsTable> {
    const id = c.req.param("asset_id") ?? "";
    const a = isId("asset", id) ? await getAsset(ctx, id) : undefined;
    if (!a || !(await canReadAsset(ctx, c.get("auth").actor, a))) throw assetNotFound(id);
    return a;
  }

  app.post(`${P}/assets`, async (c) => {
    const auth = requireScope(c, "write");
    const actor = auth.actor;
    const pageId = c.req.query("page");
    const filename = filenameOf(c.req.query("filename"));
    const alt = c.req.query("alt")?.trim() || null;
    if (alt && alt.length > 500) throw invalid("alt", "`alt` must be at most 500 characters.");
    // Before reading 50 MiB for nothing.
    const page = pageId === undefined ? null : (await loadPage(read(), actor, pageId, "edit")).page;
    const bytes = await readUpload(c, MAX_ASSET_BYTES);
    if (bytes.length === 0) throw invalid("body", "The file is empty.");
    const sha256 = sha256Hex(bytes);
    await deps.blobs.put(bytes);
    const out = await transaction(
      deps.db,
      async (tx) => {
        // Again inside the transaction: access may have changed during the upload.
        if (page) await loadPage(tx, actor, page.id, "edit");
        const space = page
          ? await getSpace(tx, page.space_id)
          : await getPersonalSpace(tx, auth.user.id);
        if (!space) throw new AwikiError("internal", "The space is missing.");
        // Also keeps two uploads from both adding the same file.
        await lockSpace(tx, space.id);
        const same = await findSameAsset(tx, {
          sha256,
          pageId: page?.id ?? null,
          ownerId: auth.user.id,
        });
        if (same) return { asset: await assetJson(tx, same), created: false };
        const limit = spaceQuota(deps.config, space);
        const used = await spaceBytes(tx, space.id);
        if (used + bytes.length > limit)
          throw overQuota({ space, limit, used, size: bytes.length, what: "this one is" });
        await recordBlob(tx, sha256, bytes.length);
        const row = await insertAsset(tx, {
          sha256,
          size: bytes.length,
          mime: sniffMime(bytes),
          filename,
          alt,
          ownerId: auth.user.id,
          spaceId: space.id,
          pageId: page?.id ?? null,
        });
        return { asset: await assetJson(tx, row), created: true };
      },
      deps.clock,
    );
    return c.json(out.asset, out.created ? 201 : 200);
  });

  app.get(`${P}/assets`, async (c) => {
    const auth = requireUser(c);
    const { limit, cursor } = pageQuery<AssetCursor>(c);
    const ctx = read();
    const rows = await listAssets(ctx, {
      ownerId: auth.user.id,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return c.json({
      items: await Promise.all(rows.slice(0, limit).map((a) => assetJson(ctx, a))),
      next_cursor: nextCursor(rows, limit),
    });
  });

  app.get(`${P}/pages/:page_id/assets`, async (c) => {
    const ctx = read();
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id"), "read");
    const { limit, cursor } = pageQuery<AssetCursor>(c);
    const rows = await listAssets(ctx, {
      pageId: page.id,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    const items = rows.slice(0, limit);
    const used = await versionsUsing(
      ctx,
      page.id,
      items.map((a) => a.id),
    );
    return c.json({
      items: await Promise.all(
        items.map(async (a) => {
          const versions = used.get(a.id) ?? [];
          return {
            ...(await assetJson(ctx, a)),
            use: {
              live: versions[0] === page.live_number,
              versions: versions.slice(0, MAX_USED_VERSIONS),
            },
          };
        }),
      ),
      next_cursor: nextCursor(rows, limit),
    });
  });

  app.get(`${P}/assets/:asset_id`, async (c) => {
    const ctx = read();
    return c.json(await assetJson(ctx, await readable(c, ctx)));
  });

  app.get(`${P}/assets/:asset_id/content`, async (c) => {
    const a = await readable(c, read());
    const bytes = await deps.blobs.get(a.sha256);
    if (!bytes) {
      throw new AwikiError("unavailable", "This file is missing from the blob store.", {
        hint: "An operator should check the blob store (`awiki server verify`).",
      });
    }
    const inline = isRaster(a.mime);
    const name = a.filename ?? a.id;
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": inline ? a.mime : "application/octet-stream",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=300",
        ETag: `"${a.sha256}"`,
        "X-Request-Id": c.get("requestId"),
      },
    });
  });

  app.delete(`${P}/assets/:asset_id`, async (c) => {
    const auth = requireScope(c, "write");
    const actor = auth.actor;
    const id = c.req.param("asset_id");
    await transaction(
      deps.db,
      async (tx) => {
        const a = isId("asset", id) ? await getAsset(tx, id) : undefined;
        if (!a) {
          // Deleting twice succeeds, for whoever could have deleted it.
          const gone = isId("asset", id)
            ? await tx.q.selectFrom("assets").selectAll().where("id", "=", id).executeTakeFirst()
            : undefined;
          if (gone && (await canReadAsset(tx, actor, gone))) return;
          throw assetNotFound(id);
        }
        if (!(await canReadAsset(tx, actor, a))) throw assetNotFound(id);
        if (a.owner_id !== auth.user.id) {
          const loaded = a.page_id ? await loadPageAccess(tx, actor, a.page_id) : null;
          const denial = loaded && editDenial(actor, loaded.access);
          if (loaded && denial && denial.code !== "not_found")
            throw denialError(denial, loaded.page);
          if (!loaded || denial) {
            throw new AwikiError("forbidden", `You can't delete ${a.id}.`, {
              hint: "Only its owner and people who can edit its page can delete it.",
              details: { need: "edit" },
            });
          }
        }
        const showing = await pagesShowing(tx, a.id);
        if (showing.length > 0) {
          const visible = [];
          for (const p of showing) {
            if (await canReadPage(tx, actor, p.id))
              visible.push({ page: p.id, version: p.live_number });
          }
          const first = visible[0]?.page;
          throw new AwikiError("conflict", `${a.id} is still used by a live page.`, {
            hint: "Publish a version that doesn't use it first.",
            next: first ? [`awiki pull ${first}`] : [],
            details: {
              reason: "referenced",
              referenced_by: visible,
              hidden: showing.length - visible.length,
            },
          });
        }
        await softDeleteAsset(tx, a.id);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });
}

function nextCursor(rows: AssetsTable[], limit: number): string | null {
  const last = rows[limit - 1];
  return rows.length > limit && last
    ? encodeCursor({ t: last.created_at, id: last.id } satisfies AssetCursor)
    : null;
}
