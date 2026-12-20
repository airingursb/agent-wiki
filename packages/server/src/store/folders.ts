/**
 * Folders (§12.8, D31): a tree of at most 3 levels inside one space. Folders
 * only list pages; they never change who can open one.
 */
import { AwikiError, newId } from "@awiki/core";
import type { FoldersTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

export const MAX_FOLDER_DEPTH = 3;
export const MAX_FOLDER_NAME = 24;

/** A trimmed folder name, or `invalid_argument`. */
export function folderName(raw: unknown, field = "name"): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
  if (name.length < 1 || name.length > MAX_FOLDER_NAME || /[/\x00-\x1f\x7f]/.test(name)) {
    throw new AwikiError(
      "invalid_argument",
      `A folder name is 1–${MAX_FOLDER_NAME} characters, without "/".`,
      { details: { field, reason: "invalid" } },
    );
  }
  return name;
}

export function getFolder(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("folders").selectAll().where("id", "=", id).executeTakeFirst();
}

export interface FolderWithPath extends FoldersTable {
  path: string;
}

/** Every folder of a space with its path: parents before children, siblings by name. */
export async function listFolders(ctx: Ctx, spaceId: string): Promise<FolderWithPath[]> {
  const rows = await ctx.q
    .selectFrom("folders")
    .selectAll()
    .where("space_id", "=", spaceId)
    .execute();
  const children = new Map<string | null, FoldersTable[]>();
  for (const r of rows) {
    const list = children.get(r.parent_id) ?? [];
    list.push(r);
    children.set(r.parent_id, list);
  }
  const out: FolderWithPath[] = [];
  const walk = (parent: string | null, prefix: string) => {
    const list = (children.get(parent) ?? []).sort((a, b) =>
      a.name.localeCompare(b.name, "en", { sensitivity: "base" }),
    );
    for (const f of list) {
      const path = prefix ? `${prefix}/${f.name}` : f.name;
      out.push({ ...f, path });
      walk(f.id, path);
    }
  };
  walk(null, "");
  return out;
}

/** The folder's path from the top (`Reports/Q4`). */
export async function folderPath(ctx: Ctx, folder: FoldersTable): Promise<string> {
  const names = [folder.name];
  let parent = folder.parent_id;
  while (parent) {
    const p = await getFolder(ctx, parent);
    if (!p) break;
    names.unshift(p.name);
    parent = p.parent_id;
  }
  return names.join("/");
}

/** Ids of the folder and everything under it. */
async function subtree(ctx: Ctx, folder: FoldersTable): Promise<FoldersTable[]> {
  const all = await ctx.q
    .selectFrom("folders")
    .selectAll()
    .where("space_id", "=", folder.space_id)
    .execute();
  const out = [folder];
  for (let i = 0; i < out.length; i++) {
    const id = (out[i] as FoldersTable).id;
    out.push(...all.filter((f) => f.parent_id === id));
  }
  return out;
}

async function parentIn(ctx: Ctx, spaceId: string, parentId: string | null) {
  if (parentId === null) return null;
  const parent = await getFolder(ctx, parentId);
  if (!parent || parent.space_id !== spaceId) {
    throw new AwikiError("not_found", `No folder ${parentId} in this space.`, {
      details: { field: "parent_id" },
    });
  }
  return parent;
}

function tooDeep(): AwikiError {
  return new AwikiError("invalid_argument", `Folders nest at most ${MAX_FOLDER_DEPTH} levels.`, {
    hint: "Put it in a folder nearer the top.",
    details: { field: "parent_id", reason: "too_deep" },
  });
}

async function assertNameFree(
  ctx: Ctx,
  spaceId: string,
  parentId: string | null,
  name: string,
  except?: string,
) {
  let q = ctx.q
    .selectFrom("folders")
    .select(["id", "name"])
    .where("space_id", "=", spaceId)
    .where((eb) =>
      parentId === null ? eb("parent_id", "is", null) : eb("parent_id", "=", parentId),
    );
  if (except) q = q.where("id", "<>", except);
  const siblings = await q.execute();
  const clash = siblings.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (clash) {
    throw new AwikiError("conflict", `There is already a folder named "${clash.name}" here.`, {
      hint: "Pick another name, or use the existing folder.",
      details: { reason: "folder_name_taken", folder: { id: clash.id } },
    });
  }
}

export async function createFolder(
  ctx: Ctx,
  o: { spaceId: string; parentId: string | null; name: string; createdBy: string },
): Promise<FoldersTable> {
  const parent = await parentIn(ctx, o.spaceId, o.parentId);
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > MAX_FOLDER_DEPTH) throw tooDeep();
  await assertNameFree(ctx, o.spaceId, o.parentId, o.name);
  const row: FoldersTable = {
    id: newId("folder"),
    space_id: o.spaceId,
    parent_id: o.parentId,
    name: o.name,
    depth,
    created_by: o.createdBy,
    created_at: ctx.now(),
  };
  await ctx.q.insertInto("folders").values(row).execute();
  return row;
}

/** Renames and/or moves a folder with its subfolders, within its space. */
export async function updateFolder(
  ctx: Ctx,
  folder: FoldersTable,
  o: { name?: string; parentId?: string | null },
): Promise<FoldersTable> {
  const name = o.name ?? folder.name;
  const parentId = o.parentId === undefined ? folder.parent_id : o.parentId;
  let depth = folder.depth;
  if (parentId !== folder.parent_id) {
    const tree = await subtree(ctx, folder);
    if (parentId !== null && tree.some((f) => f.id === parentId)) {
      throw new AwikiError("invalid_argument", "A folder can't move into itself.", {
        details: { field: "parent_id", reason: "cycle" },
      });
    }
    const parent = await parentIn(ctx, folder.space_id, parentId);
    depth = (parent?.depth ?? 0) + 1;
    const height = Math.max(...tree.map((f) => f.depth)) - folder.depth;
    if (depth + height > MAX_FOLDER_DEPTH) throw tooDeep();
    const delta = depth - folder.depth;
    if (delta !== 0) {
      for (const f of tree.slice(1)) {
        await ctx.q
          .updateTable("folders")
          .set({ depth: f.depth + delta })
          .where("id", "=", f.id)
          .execute();
      }
    }
  }
  if (name !== folder.name || parentId !== folder.parent_id) {
    await assertNameFree(ctx, folder.space_id, parentId, name, folder.id);
  }
  await ctx.q
    .updateTable("folders")
    .set({ name, parent_id: parentId, depth })
    .where("id", "=", folder.id)
    .execute();
  return { ...folder, name, parent_id: parentId, depth };
}

/** Deletes the folder, its subfolders and their listings; pages stay. */
export async function deleteFolder(ctx: Ctx, folder: FoldersTable): Promise<void> {
  const tree = await subtree(ctx, folder);
  const ids = tree.map((f) => f.id);
  await ctx.q.deleteFrom("folder_items").where("folder_id", "in", ids).execute();
  // Children first, so no row points at a deleted parent.
  for (const f of [...tree].sort((a, b) => b.depth - a.depth)) {
    await ctx.q.deleteFrom("folders").where("id", "=", f.id).execute();
  }
}

/** Puts a page in a folder; already there is fine. */
export async function addToFolder(ctx: Ctx, folderId: string, pageId: string, userId: string) {
  await ctx.q
    .insertInto("folder_items")
    .values({ folder_id: folderId, page_id: pageId, added_by: userId, added_at: ctx.now() })
    .onConflict((oc) => oc.columns(["folder_id", "page_id"]).doNothing())
    .execute();
}

export async function removeFromFolder(ctx: Ctx, folderId: string, pageId: string) {
  await ctx.q
    .deleteFrom("folder_items")
    .where("folder_id", "=", folderId)
    .where("page_id", "=", pageId)
    .execute();
}
