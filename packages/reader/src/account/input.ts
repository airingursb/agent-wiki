/**
 * What the server embeds in `/account`, `/invite` and `/share` as
 * `<script type="application/json" id="awiki-account">`.
 */
export interface AccountMe {
  id: string;
  handle: string;
  display_name: string;
  role: "admin" | "member" | "visitor";
  avatar_url: string | null;
}

export type AccountInput =
  | { mode: "account"; me: AccountMe; admin: boolean }
  | { mode: "invite"; signed_in: boolean }
  /** `me` is null for signed-out visitors, who sign in first. */
  | { mode: "share"; me: { handle: string; display_name: string } | null };

const ROLES = ["admin", "member", "visitor"] as const;
const str = (v: unknown, max: number) =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

export function parseAccountInput(raw: unknown): AccountInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.mode === "invite") return { mode: "invite", signed_in: r.signed_in === true };
  const m = r.me as Record<string, unknown> | null | undefined;
  if (r.mode === "share") {
    const h = str(m?.handle, 64);
    const n = str(m?.display_name, 200);
    return { mode: "share", me: h && n ? { handle: h, display_name: n } : null };
  }
  if (r.mode !== "account") return null;
  const id = str(m?.id, 32);
  const handle = str(m?.handle, 64);
  const name = str(m?.display_name, 200);
  const role = ROLES.find((x) => x === m?.role);
  if (!id || !handle || !name || !role) return null;
  const avatar = typeof m?.avatar_url === "string" ? m.avatar_url.slice(0, 200) : null;
  return {
    mode: "account",
    me: { id, handle, display_name: name, role, avatar_url: avatar },
    admin: r.admin === true && role === "admin",
  };
}
