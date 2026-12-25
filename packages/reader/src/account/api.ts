import { ApiError, call } from "../shell/api.js";

export { ApiError };

export interface TokenRow {
  id: string;
  name: string;
  scopes: string[];
  space: { name: string } | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface SessionRow {
  id: string;
  user_agent: string | null;
  created_at: number;
  last_seen_at: number | null;
  expires_at: number;
  current: boolean;
}

export interface InviteRow {
  id: string;
  role: "admin" | "member" | "visitor";
  note: string | null;
  created_by: { handle: string; display_name: string };
  created_at: number;
  expires_at: number;
  used_by: { handle: string; display_name: string } | null;
  state: "open" | "used" | "expired" | "revoked";
}

export interface MeReply {
  user: { handle: string; display_name: string; avatar_url?: string | null };
}

type List<T> = { items: T[]; next_cursor: string | null };

async function all<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const sep = path.includes("?") ? "&" : "?";
    const page: List<T> = await call(
      "GET",
      `${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    out.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor && out.length < 1000);
  return out;
}

/** PUTs a picture's raw bytes (D33, D35); the server checks the type again. */
export async function uploadPicture<T>(url: string, image: Blob): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": image.type || "application/octet-stream" },
      body: image,
    });
  } catch {
    throw new ApiError("network", "Couldn't reach the server. Check your connection.", null);
  }
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const e = (data?.error ?? {}) as Record<string, string>;
    throw new ApiError(
      e.code ?? "internal",
      e.message ?? `Upload failed (${res.status}).`,
      e.hint ?? null,
    );
  }
  return data as unknown as T;
}

export const api = {
  setName: (display_name: string) => call<MeReply>("PATCH", "/me/profile", { display_name }),
  setPassword: (current_password: string, new_password: string) =>
    call<void>("PUT", "/me/password", { current_password, new_password }),
  setAvatar: (image: Blob) => uploadPicture<MeReply>("/api/v1/me/avatar", image),
  removeAvatar: () => call<void>("DELETE", "/me/avatar"),
  tokens: () => all<TokenRow>("/tokens"),
  revokeToken: (id: string) => call<void>("DELETE", `/tokens/${encodeURIComponent(id)}`),
  sessions: () => all<SessionRow>("/me/sessions"),
  endSession: (id: string) => call<void>("DELETE", `/me/sessions/${encodeURIComponent(id)}`),
  endOtherSessions: () => call<{ ended: number }>("DELETE", "/me/sessions"),
  invites: () => all<InviteRow>("/invites"),
  createInvite: (role: InviteRow["role"], expires_in_days: number, note: string) =>
    call<{ invite: InviteRow; url: string }>("POST", "/invites", {
      role,
      expires_in_days,
      ...(note.trim() ? { note: note.trim() } : {}),
    }),
  revokeInvite: (id: string) => call<void>("DELETE", `/invites/${encodeURIComponent(id)}`),
  checkInvite: (code: string) =>
    call<{
      role: InviteRow["role"];
      invited_by: { handle: string; display_name: string };
      expires_at: number;
    }>("POST", "/invites/check", { code }),
  acceptInvite: (b: { code: string; handle: string; display_name: string; password: string }) =>
    call<MeReply>("POST", "/invites/accept", b),
  redeemShareLink: (secret: string) =>
    call<{ page: { id: string }; scope: "read" | "edit"; granted: boolean }>(
      "POST",
      "/share-links/redeem",
      { secret },
    ),
  signOut: () => call<void>("POST", "/auth/logout", {}),
};

/** "Chrome on macOS" from a User-Agent; good enough to tell browsers apart. */
export function describeAgent(ua: string | null): string {
  if (!ua) return "Unknown browser";
  if (/^awiki\//i.test(ua)) return "awiki CLI";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  return os ? `${browser} on ${os}` : browser;
}

/** Centre-crops an image file to a square and scales it to `size` px (D33). */
export async function squareImage(file: Blob, size = 256): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("no canvas");
  g.imageSmoothingQuality = "high";
  g.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    size,
    size,
  );
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode"))), "image/png"),
  );
}
