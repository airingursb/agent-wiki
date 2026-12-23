/**
 * A rendition as searchable chunks (§13.2): split at headings, then by size,
 * with the Markdown markup taken out so snippets read as text.
 */

import { isId } from "./ids.js";
import { headings } from "./rendition/markdown.js";

export interface Chunk {
  /** Path of headings, "Numbers › Latency"; null before the first one. */
  heading: string | null;
  /** The nearest heading alone; it is searchable with the chunk's text. */
  title: string | null;
  text: string;
}

/** Sections longer than this are split between blocks. */
const TARGET = 1500;
/** A block (paragraph, table, code) longer than this is split too. */
const MAX_BLOCK = 3000;
/** Enough for a 3 MB page; the rest of a longer one isn't searched. */
export const MAX_CHUNKS = 2000;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** One line without its Markdown markup. */
export function plainLine(line: string): string {
  if (/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line)) return ""; // table rule, or ---
  return line
    .replace(/<!--.*?-->/g, "")
    .replace(/^\s*(?:>\s?)+/, "")
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/(?<!\\)(?:\*{1,3}|`+|~~)/g, "")
    .replace(/(?<![\p{L}\p{N}\\])_{1,3}(?=\S)|(?<=[^\s\\])_{1,3}(?![\p{L}\p{N}])/gu, "")
    .replace(/(?<!\\)\|/g, " ")
    .replace(/\\([\\`*_{}[\]()#+.!|<>~-])/g, "$1")
    .replace(/\\$/, "")
    .trim();
}

/** Blocks of plain text: runs of lines between blank lines, code kept as it is. */
function blocks(lines: string[]): string[] {
  const out: string[] = [];
  let block: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = block.join("\n").trim();
    if (text) out.push(text);
    block = [];
  };
  for (const line of lines) {
    const mark = FENCE.exec(line)?.[1]?.[0];
    if (mark && (fence === null || fence === mark)) {
      flush();
      fence = fence === null ? mark : null;
    } else if (fence !== null) block.push(line);
    else if (line.trim() === "") flush();
    else {
      const plain = plainLine(line);
      if (plain) block.push(plain);
    }
  }
  flush();
  return out.flatMap(split);
}

/** Splits an overlong block at line ends or spaces, or anywhere if there are none. */
function split(block: string): string[] {
  const out: string[] = [];
  let rest = block;
  while (rest.length > MAX_BLOCK) {
    let at = Math.max(rest.lastIndexOf("\n", TARGET), rest.lastIndexOf(" ", TARGET));
    if (at < TARGET / 2) at = /[\udc00-\udfff]/.test(rest[TARGET] ?? "") ? TARGET - 1 : TARGET;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function chunkMarkdown(markdown: string): Chunk[] {
  const lines = markdown.split("\n");
  const marks = headings(markdown);
  const out: Chunk[] = [];
  const path: { level: number; text: string }[] = [];

  const section = (from: number, to: number) => {
    const title = path[path.length - 1]?.text ?? null;
    const heading = path.length ? path.map((h) => h.text).join(" › ") : null;
    let text = "";
    let some = false;
    const push = () => {
      out.push({ heading, title, text });
      some = true;
      text = "";
    };
    for (const b of blocks(lines.slice(from, to))) {
      if (text && text.length + b.length > TARGET) push();
      text = text ? `${text}\n${b}` : b;
    }
    if (text || (title && !some)) push();
  };

  section(0, marks[0]?.line ?? lines.length);
  marks.forEach((h, i) => {
    while (path.length && (path[path.length - 1] as { level: number }).level >= h.level) path.pop();
    path.push({ level: h.level, text: plainLine(h.text) });
    section(h.line + 1, marks[i + 1]?.line ?? lines.length);
  });
  return out.slice(0, MAX_CHUNKS);
}

/** Pages a rendition links to: `/p/pg_…` URLs and `awiki://space/slug` addresses. */
export function pageRefs(markdown: string): { ids: string[]; addresses: string[] } {
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const m of markdown.matchAll(/\/p\/(pg_[0-9a-z]+)/g)) {
    if (isId("page", m[1] as string)) ids.add(m[1] as string);
  }
  for (const m of markdown.matchAll(/awiki:\/\/([a-z0-9-]+\/[a-z0-9-]+)/g)) {
    addresses.add(m[1] as string);
  }
  return { ids: [...ids], addresses: [...addresses] };
}
