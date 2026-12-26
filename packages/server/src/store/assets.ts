/** Assets and which versions use them (0016, §14.1, D44). */
import { type Actor, newId, readDenial } from "@awiki/core";
import type { AssetsTable, PagesTable } from "../db/schema.js";
import type { Ctx } from "./context.js";
import { loadPageAccess } from "./pages.js";

export interface NewAsset {
  sha256: string;
  size: number;
  mime: string;
  filename: string | null;
  alt: string | null;
  ownerId: string;
  spaceId: string;
  pageId: string | null;
}

export async function insertAsset(ctx: Ctx, a: NewAsset): Promise<AssetsTable> {
  const row: AssetsTable = {
    id: newId("asset"),
    sha256: a.sha256,
    size: a.size,
    mime: a.mime,
    filename: a.filename,
    alt: a.alt,
    owner_id: a.ownerId,
    space_id: a.spaceId,
    page_id: a.pageId,
    created_at: ctx.now(),
    deleted_at: null,
  };
  await ctx.q.insertInto("assets").values(row).execute();
  return row;
}

/** The asset, unless it was deleted. */
export function getAsset(ctx: Ctx, id: string): Promise<AssetsTable | undefined> {
  return ctx.q
    .selectFrom("assets")
    .selectAll()
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
}

/** The same bytes on the same page, or among the owner's assets without a page. */
export function findSameAsset(
  ctx: Ctx,
  o: { sha256: string; pageId: string | null; ownerId: string },
): Promise<AssetsTable | undefined> {
  let q = ctx.q
    .selectFrom("assets")
    .selectAll()
    .where("sha256", "=", o.sha256)
    .where("deleted_at", "is", null);
  q =
    o.pageId === null
      ? q.where("page_id", "is", null).where("owner_id", "=", o.ownerId)
      : q.where("page_id", "=", o.pageId);
  return q.orderBy("created_at").orderBy("id").limit(1).executeTakeFirst();
}

/** Bytes of a space's assets that aren't deleted (D18). */
export async function assetBytes(ctx: Ctx, spaceId: string): Promise<number> {
  const row = await ctx.q
    .selectFrom("assets")
    .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
    .where("space_id", "=", spaceId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return Number(row?.bytes ?? 0);
}

export interface AssetCursor {
  t: number;
  id: string;
}

/** Newest first; fetches `limit + 1`. */
export function listAssets(
  ctx: Ctx,
  o: ({ ownerId: string } | { pageId: string }) & { limit: number; cursor?: AssetCursor },
): Promise<AssetsTable[]> {
  let q = ctx.q.selectFrom("assets").selectAll().where("deleted_at", "is", null);
  if ("ownerId" in o) {
    q = q.where("owner_id", "=", o.ownerId);
  } else {
    const { pageId } = o;
    q = q.where((eb) =>
      eb.or([
        eb("page_id", "=", pageId),
        eb(
          "id",
          "in",
          eb
            .selectFrom("version_assets as va")
            .innerJoin("versions as v", "v.id", "va.version_id")
            .select("va.asset_id")
            .where("v.page_id", "=", pageId),
        ),
      ]),
    );
  }
  const c = o.cursor;
  if (c) {
    q = q.where((eb) =>
      eb.or([
        eb("created_at", "<", c.t),
        eb.and([eb("created_at", "=", c.t), eb("id", "<", c.id)]),
      ]),
    );
  }
  return q
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(o.limit + 1)
    .execute();
}

/** Versions of `pageId` that use each of `assetIds`: numbers, newest first. */
export async function versionsUsing(
  ctx: Ctx,
  pageId: string,
  assetIds: string[],
): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (assetIds.length === 0) return out;
  const rows = await ctx.q
    .selectFrom("version_assets as va")
    .innerJoin("versions as v", "v.id", "va.version_id")
    .select(["va.asset_id", "v.number"])
    .where("v.page_id", "=", pageId)
    .where("va.asset_id", "in", assetIds)
    .orderBy("v.number", "desc")
    .execute();
  for (const r of rows) out.set(r.asset_id, [...(out.get(r.asset_id) ?? []), r.number]);
  return out;
}

/** Pages that aren't deleted and whose live version uses the asset. */
export function pagesShowing(ctx: Ctx, assetId: string): Promise<PagesTable[]> {
  return ctx.q
    .selectFrom("pages as p")
    .innerJoin("version_assets as va", "va.version_id", "p.live_version_id")
    .selectAll("p")
    .where("va.asset_id", "=", assetId)
    .where("p.deleted_at", "is", null)
    .orderBy("p.id")
    .execute();
}

export async function canReadPage(ctx: Ctx, actor: Actor, pageId: string): Promise<boolean> {
  const loaded = await loadPageAccess(ctx, actor, pageId);
  return loaded !== null && loaded !== undefined && readDenial(actor, loaded.access) === null;
}

/** Pages looked at when deciding whether someone can read an asset through a page that uses it. */
const MAX_PAGES = 50;

/**
 * Its owner; readers of its page; readers of a page with a version that uses it
 * (they can already see it there).
 */
export async function canReadAsset(ctx: Ctx, actor: Actor, a: AssetsTable): Promise<boolean> {
  if (actor.kind === "user" && actor.userId === a.owner_id && hasRead(actor)) return true;
  if (a.page_id && (await canReadPage(ctx, actor, a.page_id))) return true;
  const pages = await ctx.q
    .selectFrom("version_assets as va")
    .innerJoin("versions as v", "v.id", "va.version_id")
    .select("v.page_id")
    .distinct()
    .where("va.asset_id", "=", a.id)
    .orderBy("v.page_id")
    .limit(MAX_PAGES)
    .execute();
  for (const p of pages) {
    if (p.page_id !== a.page_id && (await canReadPage(ctx, actor, p.page_id))) return true;
  }
  return false;
}

const hasRead = (actor: Extract<Actor, { kind: "user" }>) =>
  !actor.token || actor.token.scopes.includes("read");

/** Ids per `… in (…)`. */
const BATCH = 500;

/**
 * Records which assets a version shows (D44): of the ones its body names,
 * those the publisher can read or an earlier version of the page already
 * shows. The publisher's own assets without a page move to this page. Returns
 * the ids that readers won't see. Safe to run again for the same version.
 */
export async function linkAssets(
  ctx: Ctx,
  actor: Extract<Actor, { kind: "user" }>,
  page: PagesTable,
  versionId: string,
  ids: string[],
): Promise<string[]> {
  const usable = new Set<string>();
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const found = await ctx.q
      .selectFrom("assets")
      .selectAll()
      .where("id", "in", batch)
      .where("deleted_at", "is", null)
      .execute();
    if (found.length === 0) continue;
    const shown = await versionsUsing(
      ctx,
      page.id,
      found.map((a) => a.id),
    );
    const mine: string[] = [];
    for (const a of found) {
      if (a.page_id === null && a.owner_id === actor.userId) mine.push(a.id);
      if (a.page_id === page.id || shown.has(a.id) || (await canReadAsset(ctx, actor, a)))
        usable.add(a.id);
    }
    if (mine.length > 0) {
      await ctx.q
        .updateTable("assets")
        .set({ page_id: page.id, space_id: page.space_id })
        .where("id", "in", mine)
        .where("page_id", "is", null)
        .execute();
    }
    const links = batch
      .filter((id) => usable.has(id))
      .map((id) => ({ version_id: versionId, asset_id: id }));
    if (links.length > 0) {
      await ctx.q
        .insertInto("version_assets")
        .values(links)
        .onConflict((oc) => oc.columns(["version_id", "asset_id"]).doNothing())
        .execute();
    }
  }
  return ids.filter((id) => !usable.has(id));
}

/** An asset as a version's readers get it: recorded for that version and not deleted. */
export function getVersionAsset(
  ctx: Ctx,
  versionId: string,
  assetId: string,
): Promise<AssetsTable | undefined> {
  return ctx.q
    .selectFrom("assets as a")
    .innerJoin("version_assets as va", "va.asset_id", "a.id")
    .selectAll("a")
    .where("va.version_id", "=", versionId)
    .where("a.id", "=", assetId)
    .where("a.deleted_at", "is", null)
    .executeTakeFirst();
}

export async function softDeleteAsset(ctx: Ctx, id: string): Promise<void> {
  await ctx.q
    .updateTable("assets")
    .set({ deleted_at: ctx.now() })
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .execute();
}
