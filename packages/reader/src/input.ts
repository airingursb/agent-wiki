import { type DisplaySettings, parseDisplay } from "./display.js";

/**
 * What the server puts into the shell page (`/p/:id`), as
 * `<script type="application/json" id="awiki-shell">…</script>`. Titles and
 * names are written by users, so they are rendered as text only; the content
 * URL is a pass URL on the content origin (design §8.3).
 *
 * The server route that writes this arrives with #29 / #8; this type is the seam.
 */
export interface ShellInput {
  page: {
    id: string;
    title: string;
    /** e.g. `awiki://alice/q4-report`. */
    address: string | null;
    visibility: "private" | "password" | "internal" | "public";
    /** Links to outside work, http(s) only (§15.6). Absent: none. */
    links?: PageLink[];
  };
  version: {
    id: string;
    number: number;
    /** Absent from older servers: treated as `html`. */
    kind?: PageKind;
    /** ms since epoch (D27). */
    created_at: number;
    author: { handle: string; display_name: string };
  };
  /** `https://content…/c/<pass>/index.html`. Must be http(s). */
  content_url: string;
  display: DisplaySettings;
  /**
   * Present only when the viewer may change who can open the page; the server
   * re-checks every change. Absent or null: the visibility badge is a plain label.
   */
  share: ShareInput | null;
  /** Who is reading and what the comments panel may offer; the server re-checks every write. */
  viewer: ViewerInput;
  /**
   * Set by `awiki review` (§11.7): a draft on this computer, not a page. No
   * sharing, home, reactions, handoffs or older versions; the rest is the same.
   */
  local?: { file: string } | null | undefined;
}

export type PageKind = "html" | "md" | "slides" | "app";
const KINDS = ["html", "md", "slides", "app"] as const;

export interface PageLink {
  rel: string;
  url: string;
}

function parseLinks(raw: unknown): PageLink[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 20).flatMap((l: Partial<PageLink> | null) => {
    const rel = str(l?.rel, 32);
    const url = str(l?.url, 2048);
    return rel !== null && url !== null && isHttpUrl(url) ? [{ rel, url }] : [];
  });
}

export interface ViewerInput {
  me: { handle: string; display_name: string } | null;
  can_comment: boolean;
  can_edit: boolean;
  can_manage: boolean;
}

const NO_VIEWER: ViewerInput = { me: null, can_comment: false, can_edit: false, can_manage: false };

function parseViewer(raw: unknown): ViewerInput {
  if (typeof raw !== "object" || raw === null) return NO_VIEWER;
  const r = raw as Record<string, unknown>;
  const me = r.me as Record<string, unknown> | null | undefined;
  const handle = str(me?.handle, 64);
  const name = str(me?.display_name, 200);
  return {
    me: handle !== null && name !== null ? { handle, display_name: name } : null,
    can_comment: r.can_comment === true,
    can_edit: r.can_edit === true,
    can_manage: r.can_manage === true,
  };
}

export interface ShareInput {
  link_edit: boolean;
  /** Access requests waiting for a decision (§12.10). */
  requests: number;
  owner: { handle: string; display_name: string };
}

export type Visibility = ShellInput["page"]["visibility"];

function parseShare(raw: unknown): ShareInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const owner = r.owner as Record<string, unknown> | undefined;
  const handle = str(owner?.handle, 64);
  const name = str(owner?.display_name, 200);
  if (typeof r.link_edit !== "boolean" || handle === null || name === null) return null;
  const n = r.requests;
  const requests = typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
  return { link_edit: r.link_edit, requests, owner: { handle, display_name: name } };
}

function parseLocal(raw: unknown): { file: string } | null {
  const file = str((raw as Record<string, unknown> | null | undefined)?.file, 1000);
  return file === null ? null : { file };
}

const VISIBILITIES = ["private", "password", "internal", "public"] as const;

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length <= max ? v : null;
}

/** Validates the embedded input. Returns null when it is unusable. */
export function parseShellInput(raw: unknown): ShellInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const page = r.page as Record<string, unknown> | undefined;
  const version = r.version as Record<string, unknown> | undefined;
  const author = version?.author as Record<string, unknown> | undefined;
  if (!page || !version || !author) return null;

  const id = str(page.id, 64);
  const title = str(page.title, 1000);
  const address =
    page.address === null || page.address === undefined ? null : str(page.address, 1000);
  const visibility = VISIBILITIES.find((v) => v === page.visibility);
  const vid = str(version.id, 64);
  const number = version.number;
  const createdAt = version.created_at;
  const handle = str(author.handle, 64);
  const displayName = str(author.display_name, 200);
  const contentUrl = str(r.content_url, 4096);
  if (
    id === null ||
    title === null ||
    (page.address !== null && page.address !== undefined && address === null) ||
    !visibility ||
    vid === null ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number < 1 ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    handle === null ||
    displayName === null ||
    contentUrl === null ||
    !isHttpUrl(contentUrl)
  ) {
    return null;
  }
  return {
    page: { id, title, address, visibility, links: parseLinks(page.links) },
    version: {
      id: vid,
      number,
      kind: KINDS.find((k) => k === version.kind) ?? "html",
      created_at: createdAt,
      author: { handle, display_name: displayName },
    },
    content_url: contentUrl,
    display: parseDisplay(r.display),
    share: parseShare(r.share),
    viewer: parseViewer(r.viewer),
    local: parseLocal(r.local),
  };
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
