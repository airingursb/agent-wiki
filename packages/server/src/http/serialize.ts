/** Rows → API shapes from `api/openapi.yaml`. */
import { TOKEN_SCOPES } from "@awiki/core";
import type { SpacesTable, UsersTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { getPersonalSpace, getSpace } from "../store/spaces.js";
import type { TokenInfo } from "../store/tokens.js";
import type { Auth } from "./env.js";

export function userRef(u: Pick<UsersTable, "id" | "handle" | "display_name">) {
  return { id: u.id, handle: u.handle, display_name: u.display_name };
}

export function spaceRef(s: Pick<SpacesTable, "id" | "name">) {
  return { id: s.id, name: s.name };
}

export async function tokenJson(ctx: Ctx, t: TokenInfo) {
  const space = t.space_id ? await getSpace(ctx, t.space_id) : undefined;
  return {
    id: t.id,
    name: t.name,
    scopes: t.scopes,
    space: space ? spaceRef(space) : null,
    created_at: t.created_at,
    expires_at: t.expires_at,
    last_used_at: t.last_used_at,
    revoked_at: t.revoked_at,
  };
}

/** `Me` (§12.1): anonymous, or the user with how they signed in and their scopes. */
export async function meJson(ctx: Ctx, auth: Auth) {
  if (!auth.user) return { kind: "anonymous" as const };
  const personal = await getPersonalSpace(ctx, auth.user.id);
  const base = {
    kind: "user" as const,
    user: userRef(auth.user),
    role: auth.user.role,
    via: auth.token ? ("token" as const) : ("session" as const),
    scopes: auth.token ? (JSON.parse(auth.token.scopes) as string[]) : [...TOKEN_SCOPES],
    personal_space: personal ? spaceRef(personal) : null,
  };
  if (!auth.token) return base;
  const { secret_hash: _hash, scopes, ...rest } = auth.token;
  return { ...base, token: await tokenJson(ctx, { ...rest, scopes: JSON.parse(scopes) }) };
}
