import type { Rendition, RenditionCheck } from "./types.js";

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const ATX = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;

interface Heading {
  line: number;
  level: number;
  text: string;
}

/** ATX headings outside fenced code blocks. */
export function headings(markdown: string): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  markdown.split("\n").forEach((l, line) => {
    const f = FENCE.exec(l)?.[1];
    if (f) {
      if (fence === null) fence = f[0] ?? null;
      else if (f[0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const m = ATX.exec(l);
    if (m?.[1] && m[2] !== undefined) out.push({ line, level: m[1].length, text: m[2] });
  });
  return out;
}

function normalise(s: string): string {
  return s.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Returns the section that starts at the first heading matching `heading`
 * (case-insensitive, ignoring emphasis) and runs until the next heading of
 * the same or a higher level. Null when no heading matches.
 */
export function extractSection(markdown: string, heading: string): string | null {
  const want = normalise(heading.replace(/^#+\s*/, ""));
  const all = headings(markdown);
  const i = all.findIndex((h) => normalise(h.text) === want);
  const start = all[i];
  if (!start) return null;
  const end = all.slice(i + 1).find((h) => h.level <= start.level);
  const lines = markdown.split("\n").slice(start.line, end ? end.line : undefined);
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderMarkdown(source: string): Rendition {
  const markdown = source.replace(/\r\n?/g, "\n").trim();
  const title = headings(markdown).find((h) => h.level === 1)?.text ?? null;
  const checks: RenditionCheck[] = [];
  if (!markdown)
    checks.push({ code: "empty", level: "warn", message: "The page has no readable text." });
  if (!title)
    checks.push({ code: "no_title", level: "info", message: "No level-1 heading found." });
  return { title, markdown: markdown ? `${markdown}\n` : "", data: [], checks };
}
