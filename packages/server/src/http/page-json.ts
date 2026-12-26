/** Page and version rows → `Page`, `Version`, `Grant` from api/openapi.yaml. */
import { type Actor, API_PREFIX, canEdit, canManage, canRead, type PageAccess } from "@awiki/core";
import type { ServerConfig } from "../config.js";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { coverVersion } from "../store/exports.js";
import { getPageLinks } from "../store/page-links.js";
import { getSpace } from "../store/spaces.js";
import { getUser } from "../store/users.js";
import { PURGE_AFTER_MS } from "./pages.js";
import { spaceRef, userRef } from "./serialize.js";

export const DISPLAY_DEFAULTS = {
  header: "full",
  toc: "auto",
  comments: "on",
  present: "auto",
  meta: "on",
} as const;

export function displayOf(page: Pick<PagesTable, "display">): Record<string, string> {
  let stored: Record<string, unknown> = {};
  try {
    stored = JSON.parse(page.display) as Record<string, unknown>;
  } catch {
    stored = {};
  }
  const out: Record<string, string> = { ...DISPLAY_DEFAULTS };
  for (const k of Object.keys(DISPLAY_DEFAULTS)) {
    if (typeof stored[k] === "string") out[k] = stored[k] as string;
  }
  return out;
}

async function userRefById(ctx: Ctx, id: string) {
  const u = await getUser(ctx, id);
  return u ? userRef(u) : { id, handle: "unknown", display_name: "Unknown user" };
}

export async function pageJson(
  ctx: Ctx,
  config: ServerConfig,
  actor: Actor,
  page: PagesTable,
  access: PageAccess,
) {
  const space = await getSpace(ctx, page.space_id);
  const spaceName = space?.name ?? "unknown";
  const cover = await coverVersion(ctx, page);
  return {
    id: page.id,
    space: space ? spaceRef(space) : { id: page.space_id, name: spaceName },
    slug: page.slug,
    address: `awiki://${spaceName}/${page.slug}`,
    url: new URL(`/p/${page.id}`, config.publicUrl).toString(),
    title: page.title,
    kind: page.kind,
    owner: await userRefById(ctx, page.owner_id),
    visibility: page.visibility,
    link_edit: page.link_edit === 1,
    display: displayOf(page),
    links: await getPageLinks(ctx, page.id),
    cover: cover ? `${API_PREFIX}/pages/${page.id}/cover?version=${cover.number}` : null,
    live: page.live_version_id ? { id: page.live_version_id, number: page.live_number } : null,
    created_at: page.created_at,
    updated_at: page.updated_at,
    deleted_at: page.deleted_at,
    ...(page.deleted_at !== null ? { purge_at: page.deleted_at + PURGE_AFTER_MS } : {}),
    permissions: {
      read: canRead(actor, access),
      edit: canEdit(actor, access),
      manage: canManage(actor, access),
    },
  };
}

/** `provenance` only for the page's managers and the version's author (§7.6). */
export async function versionJson(
  ctx: Ctx,
  v: VersionsTable,
  o: { actor: Actor; access: PageAccess },
) {
  let base: { id: string; number: number } | null = null;
  if (v.base_version_id) {
    const b = await ctx.q
      .selectFrom("versions")
      .select(["id", "number"])
      .where("id", "=", v.base_version_id)
      .executeTakeFirst();
    base = b ? { id: b.id, number: b.number } : null;
  }
  const showProvenance =
    canManage(o.actor, o.access) || (o.actor.kind === "user" && o.actor.userId === v.author_id);
  const out: Record<string, unknown> = {
    id: v.id,
    number: v.number,
    kind: v.kind,
    title: v.title,
    note: v.note,
    size: v.body_size,
    sha256: v.body_sha256,
    author: await userRefById(ctx, v.author_id),
    base,
    forced: v.forced === 1,
    created_at: v.created_at,
  };
  if (showProvenance) out.provenance = JSON.parse(v.provenance);
  return out;
}

export async function grantJson(
  ctx: Ctx,
  g: { page_id: string; user_id: string; scope: string; granted_by: string; created_at: number },
) {
  return {
    page_id: g.page_id,
    user: await userRefById(ctx, g.user_id),
    scope: g.scope,
    granted_by: await userRefById(ctx, g.granted_by),
    created_at: g.created_at,
  };
}
