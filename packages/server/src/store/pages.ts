import {
  type Actor,
  AwikiError,
  newId,
  type PageAccess,
  type PermissionTables,
  readableWhere,
  selectPageAccess,
  toPageAccess,
} from "@awiki/core";
import type { Kysely } from "kysely";
import type { PagesTable } from "../db/schema.js";
import { type Ctx, isUniqueViolation } from "./context.js";
import { checkName } from "./users.js";

function permissionDb(ctx: Ctx): Kysely<PermissionTables> {
  return ctx.q as unknown as Kysely<PermissionTables>;
}

export function getPage(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("pages").selectAll().where("id", "=", id).executeTakeFirst();
}

/** The page and the actor's access to it, through the shared loader (D5). */
export async function loadPageAccess(
  ctx: Ctx,
  actor: Actor,
  pageId: string,
): Promise<{ page: PagesTable; access: PageAccess } | null> {
  const page = await getPage(ctx, pageId);
  if (!page) return null;
  const row = await selectPageAccess(permissionDb(ctx), actor)
    .where("pages.id", "=", pageId)
    .executeTakeFirst();
  if (!row) return null;
  return { page, access: toPageAccess(row) };
}

export type SlugState =
  { state: "free" } | { state: "taken"; page: PagesTable } | { state: "aliased"; pageId: string };

/** What occupies `(space, slug)`: a page (live or deleted), an alias, or nothing. */
export async function slugState(ctx: Ctx, spaceId: string, slug: string): Promise<SlugState> {
  const page = await ctx.q
    .selectFrom("pages")
    .selectAll()
    .where("space_id", "=", spaceId)
    .where("slug", "=", slug)
    .executeTakeFirst();
  if (page) return { state: "taken", page };
  const alias = await ctx.q
    .selectFrom("page_aliases")
    .select("page_id")
    .where("space_id", "=", spaceId)
    .where("slug", "=", slug)
    .executeTakeFirst();
  return alias ? { state: "aliased", pageId: alias.page_id } : { state: "free" };
}

/** Follows aliases: the page at `(space, slug)` now. */
export async function findPageBySlug(
  ctx: Ctx,
  spaceId: string,
  slug: string,
): Promise<{ page: PagesTable; viaAlias: boolean } | null> {
  const s = await slugState(ctx, spaceId, slug);
  if (s.state === "taken") return { page: s.page, viaAlias: false };
  if (s.state === "aliased") {
    const page = await getPage(ctx, s.pageId);
    return page ? { page, viaAlias: true } : null;
  }
  return null;
}

/** Turns a title into a slug candidate: lower-case ASCII words joined by hyphens. */
export function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return s || "untitled";
}

/** `base`, else `base-2`, `base-3`, … skipping live slugs and aliases (§7.2). */
export async function uniqueSlug(ctx: Ctx, spaceId: string, base: string): Promise<string> {
  const root = slugify(base);
  for (let n = 1; n < 1000; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const candidate = `${root.slice(0, 64 - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if ((await slugState(ctx, spaceId, candidate)).state === "free") return candidate;
  }
  throw new AwikiError("conflict", `No free slug near "${root}".`, {
    hint: "Pass an explicit slug.",
    details: { reason: "slug_taken" },
  });
}

export interface NewPage {
  spaceId: string;
  slug: string;
  title: string;
  kind: PagesTable["kind"];
  ownerId: string;
  visibility: PagesTable["visibility"];
  passwordHash?: string | null;
}

/** Inserts a page with no versions yet (live_number 0). Run in the publish transaction. */
export async function insertPage(ctx: Ctx, input: NewPage): Promise<PagesTable> {
  checkName("space name", input.slug);
  const now = ctx.now();
  const row: PagesTable = {
    id: newId("page"),
    space_id: input.spaceId,
    slug: input.slug,
    title: input.title,
    kind: input.kind,
    owner_id: input.ownerId,
    visibility: input.visibility,
    password_hash: input.passwordHash ?? null,
    link_edit: 0,
    display: "{}",
    live_version_id: null,
    live_number: 0,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  try {
    await ctx.q.insertInto("pages").values(row).execute();
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AwikiError("conflict", `The slug "${input.slug}" is taken in this space.`, {
        hint: "Choose another slug.",
        details: { reason: "slug_taken" },
      });
    }
    throw err;
  }
  return row;
}

/**
 * Moves a page to `(spaceId, slug)`, leaving an alias at the old address
 * (§7, I6). A live page at the target is a conflict; an alias at the target is
 * removed, since the page now owns that address. Run in a transaction.
 */
export async function movePage(
  ctx: Ctx,
  page: PagesTable,
  target: { spaceId: string; slug: string },
): Promise<PagesTable> {
  checkName("space name", target.slug);
  if (target.spaceId === page.space_id && target.slug === page.slug) return page;
  const s = await slugState(ctx, target.spaceId, target.slug);
  if (s.state === "taken") {
    throw new AwikiError("conflict", `The slug "${target.slug}" is taken in that space.`, {
      hint: "Choose another slug.",
      details: { reason: "slug_taken", page: { id: s.page.id } },
    });
  }
  const now = ctx.now();
  if (s.state === "aliased") {
    await ctx.q
      .deleteFrom("page_aliases")
      .where("space_id", "=", target.spaceId)
      .where("slug", "=", target.slug)
      .execute();
  }
  await ctx.q
    .updateTable("pages")
    .set({ space_id: target.spaceId, slug: target.slug, updated_at: now })
    .where("id", "=", page.id)
    .execute();
  await ctx.q
    .insertInto("page_aliases")
    .values({ space_id: page.space_id, slug: page.slug, page_id: page.id, created_at: now })
    .execute();
  return { ...page, space_id: target.spaceId, slug: target.slug, updated_at: now };
}

/** Removes an alias so a new page can take its address (D13, `--slug` given explicitly). */
export async function dropAlias(ctx: Ctx, spaceId: string, slug: string): Promise<void> {
  await ctx.q
    .deleteFrom("page_aliases")
    .where("space_id", "=", spaceId)
    .where("slug", "=", slug)
    .execute();
}

export type PageSettings = Partial<
  Pick<PagesTable, "visibility" | "password_hash" | "link_edit" | "display">
>;

/** Updates settings; enforces I4 (password hash iff password visibility) before the DB does. */
export async function updatePageSettings(
  ctx: Ctx,
  page: PagesTable,
  settings: PageSettings,
): Promise<PagesTable> {
  const next = { ...page, ...settings, updated_at: ctx.now() };
  if ((next.visibility === "password") !== (next.password_hash !== null)) {
    throw new AwikiError(
      "invalid_argument",
      next.visibility === "password"
        ? "A password page needs a password."
        : "Only password pages have a password.",
      { details: { field: "password", reason: "visibility" } },
    );
  }
  await ctx.q
    .updateTable("pages")
    .set({ ...settings, updated_at: next.updated_at })
    .where("id", "=", page.id)
    .execute();
  return next;
}

export async function softDeletePage(ctx: Ctx, page: PagesTable): Promise<PagesTable> {
  if (page.deleted_at !== null) return page;
  const now = ctx.now();
  await ctx.q
    .updateTable("pages")
    .set({ deleted_at: now, updated_at: now })
    .where("id", "=", page.id)
    .execute();
  return { ...page, deleted_at: now, updated_at: now };
}

export async function restorePage(ctx: Ctx, page: PagesTable): Promise<PagesTable> {
  if (page.deleted_at === null) return page;
  const now = ctx.now();
  await ctx.q
    .updateTable("pages")
    .set({ deleted_at: null, updated_at: now })
    .where("id", "=", page.id)
    .execute();
  return { ...page, deleted_at: null, updated_at: now };
}

export interface ListPagesOptions {
  spaceId?: string;
  kind?: PagesTable["kind"];
  ownerId?: string;
  /** Only pages listed in this folder (D31). */
  folderId?: string;
  /** Case-insensitive substring of the title. */
  q?: string;
  /** Only pages that link to this (normalised) URL (§15.6). */
  linkUrl?: string;
  /** Only pages with a user grant to this user that they don't own (D34). */
  sharedWith?: string;
  /** The trash instead of live pages: deleted pages the actor could manage, newest deletion first (D34). */
  trash?: boolean;
  /** Cursor: list pages sorted before this (updated_at, or deleted_at in the trash; id). */
  after?: { at: number; id: string };
  limit: number;
}

export function listReadablePages(ctx: Ctx, actor: Actor, o: ListPagesOptions) {
  let query = permissionDb(ctx)
    .selectFrom("pages")
    .select("pages.id")
    .where((eb) =>
      o.trash
        ? eb.and([
            eb("pages.deleted_at", "is not", null),
            readableWhere(eb, actor, { includeDeleted: true }),
          ])
        : readableWhere(eb, actor),
    );
  if (o.spaceId) query = query.where("pages.space_id", "=", o.spaceId);
  if (o.ownerId) query = query.where("pages.owner_id", "=", o.ownerId);
  const ids = query;
  let full = ctx.q
    .selectFrom("pages")
    .selectAll()
    .where("id", "in", ids as never);
  if (o.kind) full = full.where("kind", "=", o.kind);
  if (o.sharedWith) {
    const uid = o.sharedWith;
    full = full
      .where("owner_id", "!=", uid)
      .where("id", "in", ctx.q.selectFrom("grants").select("page_id").where("user_id", "=", uid));
  }
  if (o.linkUrl) {
    full = full.where(
      "id",
      "in",
      ctx.q.selectFrom("page_links").select("page_id").where("url", "=", o.linkUrl),
    );
  }
  if (o.folderId) {
    full = full.where(
      "id",
      "in",
      ctx.q.selectFrom("folder_items").select("page_id").where("folder_id", "=", o.folderId),
    );
  }
  if (o.q) {
    // Case-insensitive substring of title or slug; LIKE wildcards in q are dropped.
    const needle = `%${o.q.toLowerCase().replace(/[%_\\]/g, "")}%`;
    full = full.where((eb) =>
      eb.or([eb(eb.fn("lower", ["title"]), "like", needle), eb("slug", "like", needle)]),
    );
  }
  const sortBy = o.trash ? "deleted_at" : "updated_at";
  if (o.after) {
    const a = o.after;
    full = full.where((eb) =>
      eb.or([eb(sortBy, "<", a.at), eb.and([eb(sortBy, "=", a.at), eb("id", ">", a.id)])]),
    );
  }
  return full
    .orderBy(sortBy, "desc")
    .orderBy("id")
    .limit(o.limit + 1)
    .execute();
}
