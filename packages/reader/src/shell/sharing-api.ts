/** Share links and access requests (D38) with the viewer's session; the server re-checks every call. */
import { call } from "./api.js";

type Scope = "read" | "edit";
type UserRef = { handle: string; display_name: string };

export interface ShareLink {
  id: string;
  scope: Scope;
  max_uses: number;
  uses: number;
  note: string | null;
  created_by: UserRef;
  expires_at: number;
  state: "active" | "used_up" | "expired" | "revoked";
}

export interface AccessRequest {
  id: string;
  requester: UserRef;
  scope: Scope;
  /** The requester's own words: render as text. */
  message: string | null;
  created_at: number;
}

const enc = encodeURIComponent;

async function all<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const q = new URLSearchParams({ ...query, limit: "100", ...(cursor ? { cursor } : {}) });
    const page: { items: T[]; next_cursor: string | null } = await call("GET", `${path}?${q}`);
    out.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor && out.length < 1000);
  return out;
}

/** Links that still work; used-up, expired and revoked ones are in `awiki share-link ls`. */
export async function listShareLinks(pageId: string): Promise<ShareLink[]> {
  const links = await all<ShareLink>(`/pages/${enc(pageId)}/share-links`);
  return links.filter((l) => l.state === "active");
}

export function createShareLink(
  pageId: string,
  o: { scope: Scope; max_uses: number; expires_in_days: number; note?: string },
): Promise<{ share_link: ShareLink; url: string }> {
  return call("POST", `/pages/${enc(pageId)}/share-links`, o);
}

export function revokeShareLink(id: string): Promise<void> {
  return call("DELETE", `/share-links/${enc(id)}`);
}

export function listAccessRequests(pageId: string): Promise<AccessRequest[]> {
  return all("/access-requests", { page: pageId });
}

export function decideAccessRequest(id: string, decision: "reject" | Scope): Promise<unknown> {
  return decision === "reject"
    ? call("POST", `/access-requests/${enc(id)}/reject`)
    : call("POST", `/access-requests/${enc(id)}/approve`, { scope: decision });
}
