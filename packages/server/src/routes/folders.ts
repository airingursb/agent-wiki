/**
 * Folders (§12.8, D31, api/openapi.yaml › folders). Seeing a space's folders
 * needs a role in it (deployment admins too); changing them needs
 * `canCreateIn`. Listing a folder's pages is `GET /pages?folder=`, filtered
 * by `canRead` like every page list.
 */
import {
  type Actor,
  API_PREFIX,
  AwikiError,
  canCreateIn,
  hasScope,
  isId,
  isModerator,
  type SpaceAccess,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import type { FoldersTable, SpacesTable } from "../db/schema.js";
import { requireUser } from "../http/auth.js";
import { encodeCursor, jsonBody, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { loadPage, notFound } from "../http/pages.js";
import { spaceRef, userRef } from "../http/serialize.js";
import type { Ctx } from "../store/context.js";
import {
  addToFolder,
  createFolder,
  deleteFolder,
  folderName,
  folderPath,
  getFolder,
  listFolders,
  removeFromFolder,
  updateFolder,
} from "../store/folders.js";
import { getSpace, getSpaceByName, spaceRole } from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser } from "../store/users.js";
import { rawJson } from "./pages.js";

export async function spaceAccessFor(
  ctx: Ctx,
  actor: Actor,
  space: SpacesTable,
): Promise<SpaceAccess> {
  const role = await spaceRole(ctx, space, actor.kind === "user" ? actor.userId : null);
  return { id: space.id, kind: space.kind, ownerId: space.owner_id, role };
}

/** Whether the actor may see the space's folder tree (D31). */
export function canSeeFolders(actor: Actor, space: SpaceAccess): boolean {
  if (actor.kind !== "user" || !hasScope(actor, "read")) return false;
  if (actor.token?.spaceId && actor.token.spaceId !== space.id) return false;
  return space.role !== null || isModerator(actor);
}

function folderNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No folder ${id} that you can see.`, {
    hint: "List folders with `awiki folder ls`.",
  });
}

/** The folder and its space, or 404 when the actor can't see it. */
export async function visibleFolder(ctx: Ctx, actor: Actor, id: string) {
  const folder = isId("folder", id) ? await getFolder(ctx, id) : undefined;
  const space = folder ? await getSpace(ctx, folder.space_id) : undefined;
  if (!folder || !space) throw folderNotFound(id);
  const access = await spaceAccessFor(ctx, actor, space);
  if (!canSeeFolders(actor, access)) throw folderNotFound(id);
  return { folder, space, access };
}

/** `canCreateIn` on the folder's space, or 403 (the folder is visible, so not 404). */
export function assertCanChange(actor: Actor, space: SpacesTable, access: SpaceAccess) {
  if (canCreateIn(actor, access)) return;
  const scope = actor.kind === "user" && actor.token && !hasScope(actor, "write");
  throw new AwikiError("forbidden", `You can't change folders in ${space.name}.`, {
    hint: "Ask a space admin to make you an editor.",
    details: { need: "write", ...(scope ? { reason: "scope" } : {}) },
  });
}

export async function folderJson(ctx: Ctx, f: FoldersTable, space: SpacesTable, path?: string) {
  const creator = await getUser(ctx, f.created_by);
  return {
    id: f.id,
    space: spaceRef(space),
    parent_id: f.parent_id,
    name: f.name,
    path: path ?? (await folderPath(ctx, f)),
    depth: f.depth,
    created_by: creator
      ? userRef(creator)
      : { id: f.created_by, handle: "deleted", display_name: "Deleted user" },
    created_at: f.created_at,
  };
}

function parentField(body: Record<string, unknown>): string | null | undefined {
  const v = body.parent_id;
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string" || !isId("folder", v)) {
    throw new AwikiError("invalid_argument", "`parent_id` must be a folder id (fd_…) or null.", {
      details: { field: "parent_id", reason: "pattern" },
    });
  }
  return v;
}

export function folderRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  async function spaceFor(ctx: Ctx, c: Context<AppEnv>) {
    const actor = c.get("auth").actor;
    const name = c.req.param("space") ?? "";
    const space = await getSpaceByName(ctx, name);
    const access = space ? await spaceAccessFor(ctx, actor, space) : null;
    if (!space || !access || !canSeeFolders(actor, access)) {
      throw new AwikiError("not_found", `No space named ${name} that you can see.`, {
        hint: "List your spaces with `awiki whoami`.",
      });
    }
    return { space, access };
  }

  app.get(`${P}/spaces/:space/folders`, async (c) => {
    requireUser(c);
    const { limit, cursor } = pageQuery<number>(c);
    const ctx = read();
    const { space } = await spaceFor(ctx, c);
    const all = await listFolders(ctx, space.id);
    const start = typeof cursor === "number" && cursor > 0 ? cursor : 0;
    const slice = all.slice(start, start + limit);
    const items = [];
    for (const f of slice) items.push(await folderJson(ctx, f, space, f.path));
    return c.json({
      items,
      next_cursor: start + limit < all.length ? encodeCursor(start + limit) : null,
    });
  });

  app.post(`${P}/spaces/:space/folders`, async (c) => {
    const auth = requireUser(c);
    const { raw, body } = await rawJson(c);
    const name = folderName(body.name);
    const parentId = parentField(body) ?? null;
    for (const k of Object.keys(body)) {
      if (k !== "name" && k !== "parent_id") {
        throw new AwikiError("invalid_argument", `Unknown field \`${k}\`.`, {
          details: { field: k, reason: "unknown" },
        });
      }
    }
    const { space, access } = await spaceFor(read(), c);
    assertCanChange(auth.actor, space, access);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /spaces/${space.id}/folders`, rawBody: raw },
      async (tx) => {
        const f = await createFolder(tx, {
          spaceId: space.id,
          parentId,
          name,
          createdBy: auth.user.id,
        });
        return { status: 201, body: await folderJson(tx, f, space) };
      },
    );
  });

  app.patch(`${P}/folders/:folder_id`, async (c) => {
    const auth = requireUser(c);
    const body = await jsonBody(c);
    const patch: { name?: string; parentId?: string | null } = {};
    if (body.name !== undefined) patch.name = folderName(body.name);
    const parentId = parentField(body);
    if (parentId !== undefined) patch.parentId = parentId;
    if (Object.keys(patch).length === 0) {
      throw new AwikiError("invalid_argument", "Give `name` or `parent_id`.", {
        details: { reason: "empty" },
      });
    }
    const out = await transaction(
      deps.db,
      async (tx) => {
        const { folder, space, access } = await visibleFolder(
          tx,
          auth.actor,
          c.req.param("folder_id"),
        );
        assertCanChange(auth.actor, space, access);
        return folderJson(tx, await updateFolder(tx, folder, patch), space);
      },
      deps.clock,
    );
    return c.json(out);
  });

  app.delete(`${P}/folders/:folder_id`, async (c) => {
    const auth = requireUser(c);
    await transaction(
      deps.db,
      async (tx) => {
        const { folder, space, access } = await visibleFolder(
          tx,
          auth.actor,
          c.req.param("folder_id"),
        );
        assertCanChange(auth.actor, space, access);
        await deleteFolder(tx, folder);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });

  app.put(`${P}/folders/:folder_id/pages/:page_id`, async (c) => {
    const auth = requireUser(c);
    await transaction(
      deps.db,
      async (tx) => {
        const { folder, space, access } = await visibleFolder(
          tx,
          auth.actor,
          c.req.param("folder_id"),
        );
        assertCanChange(auth.actor, space, access);
        const pageId = c.req.param("page_id");
        // Any reason the page can't be read is a 404 here (§12.8).
        await loadPage(tx, auth.actor, pageId, "read").catch(() => {
          throw notFound(pageId);
        });
        await addToFolder(tx, folder.id, pageId, auth.user.id);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });

  app.delete(`${P}/folders/:folder_id/pages/:page_id`, async (c) => {
    const auth = requireUser(c);
    await transaction(
      deps.db,
      async (tx) => {
        const { folder, space, access } = await visibleFolder(
          tx,
          auth.actor,
          c.req.param("folder_id"),
        );
        assertCanChange(auth.actor, space, access);
        await removeFromFolder(tx, folder.id, c.req.param("page_id"));
      },
      deps.clock,
    );
    return c.body(null, 204);
  });
}
