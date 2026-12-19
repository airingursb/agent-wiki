import { AwikiError } from "./errors.js";
import { isId } from "./ids.js";

/**
 * A reference to a page, as typed by a person or an agent. Every command that
 * takes `<page>` parses it here (AGENTS.md hard rule 3).
 *
 *   pg_7f3k2m9qx0ab                 page id
 *   pg_7f3k2m9qx0ab@3 / @v3         a version by number
 *   pg_7f3k2m9qx0ab@v_…             a version by id
 *   awiki://team/q4-report[@3]      space/slug address
 *   https://host/p/pg_…[@3]         page URL (also a bare /p/pg_… path)
 *   ./report.html, docs/a.md        a local file published before
 */
export type VersionRef = { number: number } | { id: string };

export type Selector =
  | { kind: "id"; id: string; version?: VersionRef }
  | { kind: "address"; space: string; slug: string; version?: VersionRef }
  | { kind: "url"; origin: string | null; id: string; version?: VersionRef }
  | { kind: "file"; path: string };

/** Space and slug names: lower-case letters, digits and inner hyphens, 1–64 characters. */
export const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const FILE_EXTENSIONS = /\.(html?|md|markdown)$/i;
const PAGE_PATH = /^\/p\/([^/@]+)(?:@([^/]+))?\/?$/;

const HINT =
  "Use a page id (pg_…), awiki://space/slug, a /p/<id> URL, or a path to a local file (prefix with ./ if needed).";

function invalid(message: string): AwikiError {
  return new AwikiError("invalid_argument", message, { hint: HINT });
}

function parseVersion(raw: string, input: string): VersionRef {
  if (isId("version", raw)) return { id: raw };
  const m = /^v?(\d+)$/.exec(raw);
  const n = m?.[1] ? Number(m[1]) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw invalid(`Bad version "${raw}" in "${input}": expected @<number>, @v<number> or @v_<id>.`);
  }
  return { number: n };
}

function splitVersion(value: string, input: string): [string, VersionRef | undefined] {
  const at = value.lastIndexOf("@");
  if (at === -1) return [value, undefined];
  return [value.slice(0, at), parseVersion(value.slice(at + 1), input)];
}

function withVersion<T extends object>(
  base: T,
  version: VersionRef | undefined,
): T & { version?: VersionRef } {
  return version ? { ...base, version } : base;
}

function pageId(id: string, input: string): string {
  if (!isId("page", id)) throw invalid(`"${id}" in "${input}" is not a page id.`);
  return id;
}

function looksLikeFile(value: string): boolean {
  return (
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.includes("/") ||
    value.includes("\\") ||
    FILE_EXTENSIONS.test(value)
  );
}

export function parseSelector(raw: string): Selector {
  const input = raw.trim();
  if (input === "") throw invalid("Empty page reference.");

  if (input.startsWith("awiki://")) {
    const [rest, version] = splitVersion(input.slice("awiki://".length), input);
    const parts = rest.split("/");
    const [space, slug] = parts;
    if (
      parts.length !== 2 ||
      !space ||
      !slug ||
      !NAME_PATTERN.test(space) ||
      !NAME_PATTERN.test(slug)
    ) {
      throw invalid(`"${input}" is not a valid address: expected awiki://<space>/<slug>.`);
    }
    return withVersion({ kind: "address" as const, space, slug }, version);
  }

  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw invalid(`"${input}" is not a valid URL.`);
    }
    const m = PAGE_PATH.exec(decodeURIComponent(url.pathname));
    if (!m?.[1]) throw invalid(`"${input}" is not a page URL: expected …/p/<page id>.`);
    const id = pageId(m[1], input);
    return withVersion(
      { kind: "url" as const, origin: url.origin, id },
      m[2] ? parseVersion(m[2], input) : undefined,
    );
  }

  const pathMatch = PAGE_PATH.exec(input);
  if (pathMatch?.[1]) {
    const id = pageId(pathMatch[1], input);
    const version = pathMatch[2] ? parseVersion(pathMatch[2], input) : undefined;
    return withVersion({ kind: "url" as const, origin: null, id }, version);
  }

  if (input.startsWith("pg_")) {
    const [id, version] = splitVersion(input, input);
    return withVersion({ kind: "id" as const, id: pageId(id, input) }, version);
  }

  if (looksLikeFile(input)) return { kind: "file", path: input };

  throw invalid(`Cannot tell what page "${input}" refers to.`);
}

/** Formats a version reference the way users type it: `@3` or `@v_…`. */
export function formatVersion(version: VersionRef): string {
  return "number" in version ? `@${version.number}` : `@${version.id}`;
}
