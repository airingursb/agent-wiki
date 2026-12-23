/** An author's links from a page to outside work (§15.6, D39). */
import { AwikiError } from "./errors.js";

export interface PageLink {
  rel: string;
  url: string;
}

export const MAX_PAGE_LINKS = 20;
const REL = /^[a-z][a-z0-9-]{0,31}$/;

function bad(message: string, hint?: string): AwikiError {
  return new AwikiError("invalid_argument", message, {
    ...(hint ? { hint } : {}),
    details: { field: "links", reason: "invalid" },
  });
}

/** The URL as it is stored and compared: http(s), normalised, without a password in it. */
export function linkUrl(raw: unknown): string {
  let url: URL | null = null;
  if (typeof raw === "string" && raw.length <= 2048) {
    try {
      url = new URL(raw);
    } catch {
      url = null;
    }
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.href.length > 2048) {
    throw bad("A link needs an http(s) URL of at most 2048 characters.");
  }
  if (url.username || url.password) {
    throw bad("A link can't carry a user name or password in its URL.");
  }
  return url.href;
}

/** `[{ rel, url }]` checked and normalised; a URL given twice keeps the last `rel`. */
export function parsePageLinks(raw: unknown): PageLink[] {
  if (!Array.isArray(raw)) throw bad("`links` must be a list of { rel, url }.");
  const out = new Map<string, PageLink>();
  for (const item of raw) {
    const { rel, url } = (
      typeof item === "object" && item !== null ? item : {}
    ) as Partial<PageLink>;
    if (typeof rel !== "string" || !REL.test(rel)) {
      throw bad(
        "A link's `rel` is one lower-case word: letters, digits and hyphens, at most 32.",
        "Say what the link is: issue, task, pr, doc, …",
      );
    }
    const href = linkUrl(url);
    out.set(href, { rel, url: href });
  }
  if (out.size > MAX_PAGE_LINKS) throw bad(`A page has at most ${MAX_PAGE_LINKS} links.`);
  return [...out.values()];
}
