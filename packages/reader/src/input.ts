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
  };
  version: {
    id: string;
    number: number;
    /** ms since epoch (D27). */
    created_at: number;
    author: { handle: string; display_name: string };
  };
  /** `https://content…/c/<pass>/index.html`. Must be http(s). */
  content_url: string;
  display: DisplaySettings;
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
    page: { id, title, address, visibility },
    version: {
      id: vid,
      number,
      created_at: createdAt,
      author: { handle, display_name: displayName },
    },
    content_url: contentUrl,
    display: parseDisplay(r.display),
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
