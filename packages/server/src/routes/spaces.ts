/**
 * Spaces (§12.3, D26, D35): list, create, read and change spaces, their
 * members and a team space's picture. Who may see a space is the same rule as
 * its folders (`canSeeFolders`): members, a personal space's owner, and
 * deployment admins; others get 404. Changes need the space's `admin` role
 * (or a deployment admin) and the `write` scope; others who can see it get 403.
 */
import {
  type Actor,
  API_PREFIX,
  AwikiError,
  hasScope,
  isModerator,
  SPACE_ROLES,
  type SpaceAccess,
  type SpaceRole,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import type { SpacesTable } from "../db/schema.js";
import { requireScope } from "../http/auth.js";
import { encodeCursor, field, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { readPicture, servePicture } from "../http/image.js";
import { avatarUrl, userRef } from "../http/serialize.js";
import { recordBlob } from "../store/blobs.js";
import type { Ctx } from "../store/context.js";
import {
  createTeamSpace,
  getSpaceByName,
  listAllSpaces,
  listMembers,
  listSpacesForUser,
  putMember,
  removeMember,
  setSpaceAvatar,
  updateSpace,
} from "../store/spaces.js";
import { readCtx, transaction } from "../store/tx.js";
import { findUser, getUser } from "../store/users.js";
import { canSeeFolders as canSeeSpace, spaceAccessFor } from "./folders.js";
import { rawJson } from "./pages.js";

const DEFAULT_VISIBILITIES = ["private", "internal", "public"] as const;
type DefaultVisibility = (typeof DEFAULT_VISIBILITIES)[number];

/** Change a space's settings, members or picture: its admin, or a deployment admin. */
export function canManageSpace(actor: Actor, space: SpaceAccess): boolean {
  if (actor.kind !== "user" || !hasScope(actor, "write")) return false;
  if (actor.token?.spaceId && actor.token.spaceId !== space.id) return false;
  return space.role === "admin" || isModerator(actor);
}

/** Where a space's picture is served; a personal space shows its owner's (D35). */
export async function spaceAvatarUrl(ctx: Ctx, s: SpacesTable): Promise<string | null> {
  if (s.kind === "personal") {
    const owner = await getUser(ctx, s.owner_id);
    return owner ? avatarUrl(owner.id, owner.avatar_sha256) : null;
  }
  return s.avatar_sha256
    ? `/api/v1/spaces/${s.name}/avatar?v=${s.avatar_sha256.slice(0, 16)}`
    : null;
}

/** `Space` from api/openapi.yaml. */
export async function spaceJson(ctx: Ctx, s: SpacesTable, myRole: SpaceRole | null) {
  const owner = await getUser(ctx, s.owner_id);
  return {
    id: s.id,
    name: s.name,
    title: s.title,
    kind: s.kind,
    owner: owner
      ? userRef(owner)
      : { id: s.owner_id, handle: "deleted", display_name: "Deleted user" },
    default_visibility: s.default_visibility,
    my_role: myRole,
    avatar_url: await spaceAvatarUrl(ctx, s),
    created_at: s.created_at,
  };
}

function visibilityField(body: Record<string, unknown>): DefaultVisibility | undefined {
  const v = body.default_visibility;
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !(DEFAULT_VISIBILITIES as readonly string[]).includes(v)) {
    throw new AwikiError(
      "invalid_argument",
      "`default_visibility` must be private, internal or public.",
      { details: { field: "default_visibility", reason: "invalid" } },
    );
  }
  return v as DefaultVisibility;
}

const notFound = (name: string) =>
  new AwikiError("not_found", `No space named ${name} that you can see.`, {
    hint: "List your spaces with `awiki space ls`.",
  });

export function spaceRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** The space named in the path, or 404 when the actor can't see it. */
  async function visible(ctx: Ctx, c: Context<AppEnv>) {
    const actor = c.get("auth").actor;
    const name = (c.req.param("space") ?? "").slice(0, 64);
    const space = await getSpaceByName(ctx, name);
    const access = space ? await spaceAccessFor(ctx, actor, space) : null;
    if (!space || !access || !canSeeSpace(actor, access)) throw notFound(name);
    return { space, access, actor };
  }

  /** `visible`, then 403 unless the actor may manage it. */
  async function managed(ctx: Ctx, c: Context<AppEnv>) {
    const v = await visible(ctx, c);
    if (!canManageSpace(v.actor, v.access)) {
      const scope = v.actor.kind === "user" && v.actor.token && !hasScope(v.actor, "write");
      throw new AwikiError("forbidden", `Only admins of ${v.space.name} can change it.`, {
        hint: "Ask a space admin, or see who they are with `awiki space members`.",
        details: { need: "manage", ...(scope ? { reason: "scope" } : {}) },
      });
    }
    return v;
  }

  app.get(`${P}/spaces`, async (c) => {
    const auth = requireScope(c, "read");
    const { limit, cursor } = pageQuery<{ o: number }>(c);
    const ctx = read();
    const actor = auth.actor;
    const all = isModerator(actor)
      ? await listAllSpaces(ctx)
      : await listSpacesForUser(ctx, auth.user.id);
    const token = actor.kind === "user" ? actor.token?.spaceId : null;
    const mine = all
      .filter((s) => !token || s.id === token)
      .sort((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "personal" ? -1 : 1,
      );
    const offset = cursor?.o ?? 0;
    const page = mine.slice(offset, offset + limit);
    const items = [];
    for (const s of page)
      items.push(await spaceJson(ctx, s, (await spaceAccessFor(ctx, actor, s)).role));
    return c.json({
      items,
      next_cursor: offset + limit < mine.length ? encodeCursor({ o: offset + limit }) : null,
    });
  });

  app.post(`${P}/spaces`, async (c) => {
    const auth = requireScope(c, "write");
    if (auth.user.role === "visitor") {
      throw new AwikiError("forbidden", "Visitors can't create spaces.", {
        hint: "Ask an admin to create the space and add you to it.",
        details: { need: "create_space" },
      });
    }
    const { raw, body } = await rawJson(c);
    const name = field.string(body, "name", { max: 64 });
    const title = field.string(body, "title", { max: 200, optional: true }) ?? name;
    const visibility = visibilityField(body);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: "POST /spaces", rawBody: raw },
      async (tx) => {
        const space = await createTeamSpace(tx, {
          name,
          title,
          ownerId: auth.user.id,
          ...(visibility ? { defaultVisibility: visibility } : {}),
        });
        return { status: 201, body: await spaceJson(tx, space, "admin") };
      },
    );
  });

  app.get(`${P}/spaces/:space`, async (c) => {
    requireScope(c, "read");
    const ctx = read();
    const { space, access } = await visible(ctx, c);
    return c.json(await spaceJson(ctx, space, access.role));
  });

  app.patch(`${P}/spaces/:space`, async (c) => {
    const auth = requireScope(c, "write");
    const { raw, body } = await rawJson(c);
    const title = field.string(body, "title", { max: 200, optional: true });
    const visibility = visibilityField(body);
    if (title === undefined && visibility === undefined) {
      throw new AwikiError("invalid_argument", "Send `title` or `default_visibility`.", {
        details: { field: "body", reason: "missing" },
      });
    }
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `PATCH /spaces/${c.req.param("space")}`, rawBody: raw },
      async (tx) => {
        const { space, access } = await managed(tx, c);
        if (title !== undefined && space.kind === "personal") {
          throw new AwikiError(
            "invalid_argument",
            "A personal space's title is its owner's display name.",
            {
              hint: "Change your name with `awiki profile set --name`.",
              details: { field: "title", reason: "personal" },
            },
          );
        }
        await updateSpace(tx, space.id, {
          ...(title !== undefined ? { title } : {}),
          ...(visibility ? { default_visibility: visibility } : {}),
        });
        const fresh = (await getSpaceByName(tx, space.name)) ?? space;
        return { status: 200, body: await spaceJson(tx, fresh, access.role) };
      },
    );
  });

  app.get(`${P}/spaces/:space/avatar`, async (c) => {
    // Like profile pictures: signed-in viewers only, and 404 for everyone else.
    const none = new AwikiError("not_found", "No picture.");
    if (!c.get("auth").user) throw none;
    const ctx = read();
    const space = await visible(ctx, c).then(
      (v) => v.space,
      () => null,
    );
    if (!space?.avatar_sha256 || space.kind === "personal") throw none;
    const served = servePicture(c, await deps.blobs.get(space.avatar_sha256));
    if (!served) throw none;
    return served;
  });

  const personalPicture = () =>
    new AwikiError("invalid_argument", "A personal space shows its owner's profile picture.", {
      hint: "Change it with `awiki profile set --avatar <file>`.",
      details: { field: "space", reason: "personal" },
    });

  app.put(`${P}/spaces/:space/avatar`, async (c) => {
    requireScope(c, "write");
    const { space, access } = await managed(read(), c);
    if (space.kind === "personal") throw personalPicture();
    const bytes = await readPicture(c);
    const ref = await deps.blobs.put(bytes);
    await transaction(
      deps.db,
      async (tx) => {
        await recordBlob(tx, ref.sha256, ref.size);
        await setSpaceAvatar(tx, space.id, ref.sha256);
      },
      deps.clock,
    );
    const ctx = read();
    const fresh = (await getSpaceByName(ctx, space.name)) ?? space;
    return c.json(await spaceJson(ctx, fresh, access.role));
  });

  app.delete(`${P}/spaces/:space/avatar`, async (c) => {
    requireScope(c, "write");
    const ctx = read();
    const { space } = await managed(ctx, c);
    if (space.kind === "personal") throw personalPicture();
    await setSpaceAvatar(ctx, space.id, null);
    return c.body(null, 204);
  });

  app.get(`${P}/spaces/:space/members`, async (c) => {
    requireScope(c, "read");
    const ctx = read();
    const { space } = await visible(ctx, c);
    const { limit, cursor } = pageQuery<{ o: number }>(c);
    const rows = space.kind === "personal" ? [] : await listMembers(ctx, space.id);
    const offset = cursor?.o ?? 0;
    const page = rows.slice(offset, offset + limit);
    const items = [];
    for (const m of page) items.push(await memberJson(ctx, m));
    return c.json({
      items,
      next_cursor: offset + limit < rows.length ? encodeCursor({ o: offset + limit }) : null,
    });
  });

  async function targetUser(ctx: Ctx, c: Context<AppEnv>) {
    const ref = (c.req.param("user") ?? "").slice(0, 64);
    const user = await findUser(ctx, ref);
    if (!user || user.disabled_at !== null) {
      throw new AwikiError("not_found", `No user ${ref}.`, {
        hint: "Check the handle; people join with an invite first.",
      });
    }
    return user;
  }

  app.put(`${P}/spaces/:space/members/:user`, async (c) => {
    const auth = requireScope(c, "write");
    const { raw, body } = await rawJson(c);
    const role = field.string(body, "role", { max: 16 });
    if (!(SPACE_ROLES as readonly string[]).includes(role)) {
      throw new AwikiError("invalid_argument", "`role` must be viewer, editor or admin.", {
        details: { field: "role", reason: "invalid" },
      });
    }
    return idempotentWrite(
      c,
      deps,
      {
        actorId: auth.user.id,
        route: `PUT /spaces/${c.req.param("space")}/members/${c.req.param("user")}`,
        rawBody: raw,
      },
      async (tx) => {
        const { space } = await managed(tx, c);
        const user = await targetUser(tx, c);
        const row = await putMember(tx, space, {
          userId: user.id,
          role: role as SpaceRole,
          addedBy: auth.user.id,
        });
        return { status: 200, body: await memberJson(tx, row) };
      },
    );
  });

  app.delete(`${P}/spaces/:space/members/:user`, async (c) => {
    requireScope(c, "write");
    await transaction(
      deps.db,
      async (tx) => {
        const { space } = await managed(tx, c);
        const user = await targetUser(tx, c);
        await removeMember(tx, space, user.id);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });
}

async function memberJson(
  ctx: Ctx,
  m: { user_id: string; role: SpaceRole; added_by: string; added_at: number },
) {
  const [user, by] = await Promise.all([getUser(ctx, m.user_id), getUser(ctx, m.added_by)]);
  const ref = (u: typeof user, id: string) =>
    u ? userRef(u) : { id, handle: "deleted", display_name: "Deleted user" };
  return {
    user: ref(user, m.user_id),
    role: m.role,
    added_by: ref(by, m.added_by),
    added_at: m.added_at,
  };
}
