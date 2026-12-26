import type { Visibility } from "../input.js";

/**
 * The few API calls the shell makes, with the viewer's session cookie. They run
 * only on a click in the shell, never because of a message from the page (D11).
 * The server checks the Origin header and permissions on every write.
 */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string | null,
  ) {
    super(message);
  }
}

export interface Grant {
  user: { handle: string; display_name: string };
  scope: "read" | "edit";
}

export interface PageSharing {
  visibility: Visibility;
  link_edit: boolean;
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("network", "Couldn't reach the server. Check your connection.", null);
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const e = (data?.error ?? {}) as Record<string, unknown>;
    throw new ApiError(
      typeof e.code === "string" ? e.code : "internal",
      typeof e.message === "string" ? e.message : `Request failed (${res.status}).`,
      typeof e.hint === "string" ? e.hint : null,
    );
  }
  return data as T;
}

const enc = encodeURIComponent;

export async function updateSharing(
  pageId: string,
  change: { visibility?: Visibility; password?: string; link_edit?: boolean },
): Promise<PageSharing> {
  // The reply is the page itself (`Page` in api/openapi.yaml).
  const page = await call<PageSharing>("PATCH", `/pages/${enc(pageId)}`, change);
  return { visibility: page.visibility, link_edit: page.link_edit };
}

export async function listGrants(pageId: string): Promise<Grant[]> {
  const out: Grant[] = [];
  let cursor: string | null = null;
  do {
    const q: string = cursor ? `?limit=100&cursor=${enc(cursor)}` : "?limit=100";
    const r: { items: Grant[]; next_cursor: string | null } = await call(
      "GET",
      `/pages/${enc(pageId)}/grants${q}`,
    );
    out.push(...r.items);
    cursor = r.next_cursor;
  } while (cursor && out.length < 1000);
  return out;
}

export function putGrant(pageId: string, handle: string, scope: Grant["scope"]): Promise<Grant> {
  return call("PUT", `/pages/${enc(pageId)}/grants/${enc(handle)}`, { scope });
}

export function deleteGrant(pageId: string, handle: string): Promise<void> {
  return call("DELETE", `/pages/${enc(pageId)}/grants/${enc(handle)}`);
}

export type PageKind = "html" | "md" | "slides" | "app";

export interface PageSummary {
  id: string;
  title: string;
  kind: PageKind;
  visibility: Visibility;
  space: { name: string };
  owner: { handle: string; display_name: string };
  live: { number: number } | null;
  /** The picture of the page, when it has one (§14.6). */
  cover?: string | null;
  updated_at: number;
  /** Set on pages in the trash, with `purge_at` (D34). */
  deleted_at?: number | null;
  purge_at?: number;
  permissions?: { read: boolean; edit: boolean; manage: boolean };
}

export interface PageListQuery {
  space?: string;
  folder?: string;
  owner?: "me";
  kind?: PageKind;
  q?: string;
  /** Only pages shared with me directly (D34). */
  shared?: "true";
  /** Deleted pages I can restore, newest deletion first (D34). */
  trash?: "true";
  cursor?: string;
}

export interface SearchQuery {
  q: string;
  space?: string;
  folder?: string;
  owner?: "me";
  kind?: PageKind;
  limit?: number;
}

export interface SearchHit {
  page: PageSummary;
  /** Path of headings above the match, or null. */
  heading: string | null;
  snippet: { text: string; highlights: [number, number][] } | null;
}

/** `GET /search` (§13.3): title matches and text matches, each page once. */
export function searchText(query: SearchQuery): Promise<{
  title: { items: SearchHit[]; more: boolean };
  body: { items: SearchHit[]; more: boolean };
}> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
  return call("GET", `/search?${params}`);
}

/** Moves a page to the trash (`awiki delete`). Needs `canManage`. */
export function deletePage(pageId: string): Promise<PageSummary> {
  return call("DELETE", `/pages/${enc(pageId)}`);
}

/** Brings a page back from the trash (`awiki restore`). */
export function restorePage(pageId: string): Promise<PageSummary> {
  return call("POST", `/pages/${enc(pageId)}/restore`);
}

/** One page of `GET /pages`, newest first, already filtered to what the viewer can read. */
export function listPages(
  query: PageListQuery,
): Promise<{ items: PageSummary[]; next_cursor: string | null }> {
  const params = new URLSearchParams({ limit: "50" });
  for (const [k, v] of Object.entries(query)) if (v) params.set(k, v);
  return call("GET", `/pages?${params}`);
}

export function signOut(): Promise<void> {
  return call("POST", "/auth/logout", {});
}

/** A pass for one version, made now (§8.3): what small slides load. */
export async function freshUrl(pageId: string, version: string): Promise<string> {
  const pass = await call<{ url: string }>("POST", `/pages/${enc(pageId)}/passes`, { version });
  return pass.url;
}

/** A file of a page (§14.1). The name is user-written: render as text. */
export interface Asset {
  id: string;
  filename: string | null;
  mime: string;
  size: number;
  use?: { live: boolean; versions: number[] };
}

export async function listAssets(pageId: string): Promise<Asset[]> {
  const out: Asset[] = [];
  let cursor = "";
  do {
    const r = await call<{ items: Asset[]; next_cursor: string | null }>(
      "GET",
      `/pages/${enc(pageId)}/assets?limit=100${cursor ? `&cursor=${enc(cursor)}` : ""}`,
    );
    out.push(...r.items);
    cursor = r.next_cursor ?? "";
  } while (cursor && out.length < 1000);
  return out;
}

export function deleteAsset(id: string): Promise<void> {
  return call("DELETE", `/assets/${enc(id)}`);
}

export interface Pdf {
  state: "pending" | "ready" | "failed";
  size: number | null;
  url: string | null;
}

/** Asks for a PDF, or how far it is (§14.5): the same call for both. */
export function requestPdf(
  pageId: string,
  o: { version: string; paper?: "a4" | "letter"; landscape?: boolean },
): Promise<Pdf> {
  return call("POST", `/pages/${enc(pageId)}/pdf`, o);
}

/** A folder (D31). Names are user-written: render as text. */
export interface Folder {
  id: string;
  space: { id: string; name: string };
  parent_id: string | null;
  name: string;
  path: string;
  depth: number;
}

/** Every folder of a space, parents first (one request covers 200). */
export async function listFolders(space: string): Promise<Folder[]> {
  const out: Folder[] = [];
  let cursor = "";
  do {
    const page = await call<{ items: Folder[]; next_cursor: string | null }>(
      "GET",
      `/spaces/${enc(space)}/folders?limit=200${cursor ? `&cursor=${enc(cursor)}` : ""}`,
    );
    out.push(...page.items);
    cursor = page.next_cursor ?? "";
  } while (cursor);
  return out;
}

export function createFolder(space: string, name: string, parentId: string | null) {
  return call<Folder>("POST", `/spaces/${enc(space)}/folders`, { name, parent_id: parentId });
}

export function updateFolder(id: string, change: { name?: string; parent_id?: string | null }) {
  return call<Folder>("PATCH", `/folders/${enc(id)}`, change);
}

export function deleteFolder(id: string): Promise<void> {
  return call("DELETE", `/folders/${enc(id)}`);
}

export function addToFolder(folderId: string, pageId: string): Promise<void> {
  return call("PUT", `/folders/${enc(folderId)}/pages/${enc(pageId)}`);
}

export function removeFromFolder(folderId: string, pageId: string): Promise<void> {
  return call("DELETE", `/folders/${enc(folderId)}/pages/${enc(pageId)}`);
}

/** What the top bar shows about a version. */
export interface VersionView {
  id: string;
  number: number;
  title: string;
  created_at: number;
  author: { handle: string; display_name: string };
}

/**
 * A fresh content pass for the live version and what the top bar shows about
 * it: the shell swaps the iframe to it when a new version is published (§8.8).
 */
export async function liveView(pageId: string): Promise<{ url: string; version: VersionView }> {
  const pass = await call<{ url: string; version: { id: string; number: number } }>(
    "POST",
    `/pages/${enc(pageId)}/passes`,
    {},
  );
  const got = await call<{ version: VersionView }>(
    "GET",
    `/pages/${enc(pageId)}?version=${enc(pass.version.id)}`,
  );
  const v = got.version;
  return {
    url: pass.url,
    version: {
      id: v.id,
      number: v.number,
      title: v.title,
      created_at: v.created_at,
      author: { handle: v.author.handle, display_name: v.author.display_name },
    },
  };
}
