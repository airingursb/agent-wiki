/**
 * What the server embeds in `/spaces/<name>/settings` as
 * `<script type="application/json" id="awiki-space">` (D35). Titles and
 * names are user-written, so they are rendered as text only.
 */
import type { AccountMe } from "../account/input.js";

export type SpaceRole = "viewer" | "editor" | "admin";
export type Visibility = "private" | "internal" | "public";

export interface SpaceInfo {
  name: string;
  title: string;
  kind: "personal" | "team";
  owner: { handle: string; display_name: string };
  default_visibility: Visibility;
  my_role: SpaceRole | null;
  avatar_url: string | null;
}

export interface SpaceInput {
  me: AccountMe;
  space: SpaceInfo;
  can_manage: boolean;
}

const ROLES = ["viewer", "editor", "admin"] as const;
const VIS = ["private", "internal", "public"] as const;
const USER_ROLES = ["admin", "member", "visitor"] as const;
const str = (v: unknown, max: number) =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

export function parseSpace(raw: unknown): SpaceInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const s = raw as Record<string, unknown>;
  const owner = s.owner as Record<string, unknown> | undefined;
  const name = str(s.name, 64);
  const title = str(s.title, 200);
  const kind = s.kind === "personal" || s.kind === "team" ? s.kind : null;
  const vis = VIS.find((x) => x === s.default_visibility);
  const ownerHandle = str(owner?.handle, 64);
  const ownerName = str(owner?.display_name, 200);
  if (!name || !title || !kind || !vis || !ownerHandle || !ownerName) return null;
  return {
    name,
    title,
    kind,
    owner: { handle: ownerHandle, display_name: ownerName },
    default_visibility: vis,
    my_role: ROLES.find((x) => x === s.my_role) ?? null,
    avatar_url: typeof s.avatar_url === "string" ? s.avatar_url.slice(0, 200) : null,
  };
}

export function parseSpaceInput(raw: unknown): SpaceInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const m = r.me as Record<string, unknown> | undefined;
  const id = str(m?.id, 32);
  const handle = str(m?.handle, 64);
  const name = str(m?.display_name, 200);
  const role = USER_ROLES.find((x) => x === m?.role);
  const space = parseSpace(r.space);
  if (!id || !handle || !name || !role || !space) return null;
  const avatar = typeof m?.avatar_url === "string" ? m.avatar_url.slice(0, 200) : null;
  return {
    me: { id, handle, display_name: name, role, avatar_url: avatar },
    space,
    can_manage: r.can_manage === true,
  };
}
