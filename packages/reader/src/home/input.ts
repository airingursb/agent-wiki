/**
 * What the server embeds in `/` as `<script type="application/json" id="awiki-home">`:
 * the viewer and the spaces they belong to. Names are user-written, so they
 * are rendered as text only.
 */
export interface HomeInput {
  me: {
    handle: string;
    display_name: string;
    role: "admin" | "member" | "visitor";
    avatar_url: string | null;
  };
  /**
   * `can_edit`: the viewer may add folders here; `can_manage`: may change its
   * settings (D35). The API checks both again. `title` and `avatar_url` are
   * optional so older pages still parse.
   */
  spaces: {
    name: string;
    title?: string;
    kind: "personal" | "team";
    avatar_url?: string | null;
    can_edit: boolean;
    can_manage?: boolean;
  }[];
}

const ROLES = ["admin", "member", "visitor"] as const;

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

export function parseHomeInput(raw: unknown): HomeInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const me = r.me as Record<string, unknown> | undefined;
  const handle = str(me?.handle, 64);
  const name = str(me?.display_name, 200);
  const role = ROLES.find((x) => x === me?.role);
  if (!handle || !name || !role || !Array.isArray(r.spaces)) return null;
  const spaces: HomeInput["spaces"] = [];
  for (const s of r.spaces.slice(0, 500)) {
    const sp = s as Record<string, unknown> | null;
    const spaceName = str(sp?.name, 64);
    const kind = sp?.kind === "personal" || sp?.kind === "team" ? sp.kind : null;
    if (!spaceName || !kind) continue;
    const title = str(sp?.title, 200);
    spaces.push({
      name: spaceName,
      ...(title ? { title } : {}),
      kind,
      ...(typeof sp?.avatar_url === "string" ? { avatar_url: sp.avatar_url.slice(0, 200) } : {}),
      can_edit: sp?.can_edit === true,
      ...(sp?.can_manage === true ? { can_manage: true } : {}),
    });
  }
  const avatar = typeof me?.avatar_url === "string" ? me.avatar_url.slice(0, 200) : null;
  return { me: { handle, display_name: name, role, avatar_url: avatar }, spaces };
}
