/**
 * Asset references in page bodies (§14.1, D44). Pages name an asset as
 * `/assets/ast_…`. All of this works on the text, not a parsed document, so it
 * is linear in the body whatever the body holds.
 */
import { isId } from "./ids.js";

export const ASSET_PATH = "/assets/";
const ID_LENGTH = "ast_".length + 12;

/** What a page writes to show the asset. */
export const assetUrl = (id: string): string => `${ASSET_PATH}${id}`;

/** Every place `body` names an asset, in order. */
function* mentions(body: string): Generator<{ at: number; id: string }> {
  for (let at = body.indexOf(ASSET_PATH); at !== -1; at = body.indexOf(ASSET_PATH, at + 1)) {
    const from = at + ASSET_PATH.length;
    const id = body.slice(from, from + ID_LENGTH);
    // `ast_…` followed by more id characters is some longer name, not an id.
    if (isId("asset", id) && !/[0-9A-Za-z_-]/.test(body[from + ID_LENGTH] ?? "")) yield { at, id };
  }
}

/** Ids of the assets a body names, each once, in order of appearance. */
export function assetRefs(body: string): string[] {
  return [...new Set([...mentions(body)].map((m) => m.id))];
}

/**
 * Makes the body's asset addresses relative (`assets/ast_…`), so they resolve
 * under the pass path (§8.3). Only where an address stands: after a quote, a
 * bracket, `=` or `,`, or in a `srcset` list. Prose that mentions one is kept.
 */
export function relativeAssetUrls(html: string): string {
  let out = "";
  let from = 0;
  for (const { at } of mentions(html)) {
    const before = html[at - 1] ?? "";
    const after = at + ASSET_PATH.length + ID_LENGTH;
    const isUrl =
      /["'`(=,]/.test(before) ||
      // `srcset="/assets/a 1x, /assets/b 2x"`
      (/\s/.test(before) && /^\s+[\d.]+[wx]\b/.test(html.slice(after, after + 16)));
    if (!isUrl) continue;
    out += html.slice(from, at);
    from = at + 1; // drops the leading slash
  }
  return out + html.slice(from);
}

/** A `data:` image in a page body: `[start, end)` of the whole URI, and its base64. */
export interface InlineImage {
  start: number;
  end: number;
  base64: string;
}

/** Inline images larger than this are taken out of the body at publish (D18). */
export const INLINE_IMAGE_MAX_BYTES = 64 * 1024;

const DATA_IMAGE = /data:image\/[a-z0-9.+-]{1,40};base64,/gi;
const isBase64 = (c: number) =>
  (c >= 65 && c <= 90) || // A–Z
  (c >= 97 && c <= 122) || // a–z
  (c >= 48 && c <= 57) || // 0–9
  c === 43 || // +
  c === 47 || // /
  c === 61; // =

/**
 * The base64 `data:` images in `src="…"`, `poster="…"`, `href="…"` (SVG images)
 * and `url(…)` whose decoded size is over `minBytes`. Ones inside scripts are
 * left alone: a script may compare or slice the string it holds.
 */
export function inlineImages(html: string, minBytes = INLINE_IMAGE_MAX_BYTES): InlineImage[] {
  const out: InlineImage[] = [];
  const scripts = scriptRanges(html);
  let script = 0;
  for (const m of html.matchAll(DATA_IMAGE)) {
    const start = m.index;
    const from = start + m[0].length;
    const lead = html.slice(Math.max(0, start - 24), start);
    if (!/(?:\b(?:src|poster|href)\s*=\s*["']?|\burl\(\s*["']?)$/i.test(lead)) continue;
    while (script < scripts.length && (scripts[script]?.[1] ?? 0) <= start) script++;
    if (start >= (scripts[script]?.[0] ?? Number.POSITIVE_INFINITY)) continue;
    let end = from;
    while (end < html.length && isBase64(html.charCodeAt(end))) end++;
    // Anything but the end of the address means the base64 is broken: leave it.
    if (!/^(?:\s*["')>]|\s|$)/.test(html.slice(end, end + 2))) continue;
    if (((end - from) * 3) / 4 <= minBytes) continue;
    out.push({ start, end, base64: html.slice(from, end) });
  }
  return out;
}

/** `[start, end)` of each `<script>…</script>`; an unclosed one runs to the end. */
function scriptRanges(html: string): [number, number][] {
  const out: [number, number][] = [];
  const open = /<script\b/gi;
  const close = /<\/script/gi;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    close.lastIndex = m.index;
    const end = close.exec(html)?.index ?? html.length;
    out.push([m.index, end]);
    open.lastIndex = end;
  }
  return out;
}
