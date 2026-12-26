/** What a public page says about itself to link previews (§8.7). Only call it for public pages. */
import { API_PREFIX } from "@awiki/core";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import { storedRendition } from "../rendition.js";
import type { Ctx } from "../store/context.js";
import { coverVersion } from "../store/exports.js";
import type { AppDeps } from "./env.js";
import { escapeHtml } from "./html.js";

const MAX = 200;

/** The first paragraph of a rendition as plain text: no heading, table, list, quote or code. */
export function firstParagraph(markdown: string): string | null {
  const blocks = markdown.replace(/^(`{3,}|~{3,})[\s\S]*?^\1.*$/gm, "").split(/\n\s*\n/);
  for (const block of blocks) {
    const b = block.trim();
    if (!b || /^(#|\||>|[-*+] |\d+[.)] |!\[|<|---)/.test(b)) continue;
    const text = b
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\\([^\w\s])/g, "$1")
      .replace(/\*\*|__|`/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const chars = [...text];
    return chars.length > MAX ? `${chars.slice(0, MAX - 1).join("")}…` : text;
  }
  return null;
}

export async function previewTags(
  ctx: Ctx,
  deps: AppDeps,
  page: PagesTable,
  version: VersionsTable,
): Promise<string> {
  const [cover, rendition] = await Promise.all([
    coverVersion(ctx, page),
    // Not computed here: a page view shouldn't wait for it.
    storedRendition(ctx, deps.blobs, version.id),
  ]);
  const about = rendition && firstParagraph(rendition.markdown);
  const image =
    cover &&
    new URL(`${API_PREFIX}/pages/${page.id}/cover?version=${cover.number}`, deps.config.publicUrl);
  const tag = (name: string, value: string) =>
    `<meta property="og:${name}" content="${escapeHtml(value)}">`;
  return [
    tag("title", version.title),
    tag("type", "article"),
    ...(about ? [tag("description", about)] : []),
    ...(image ? [tag("image", image.href)] : []),
  ].join("");
}
