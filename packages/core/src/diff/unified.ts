import { LineTable, splitLines } from "./lines.js";
import { type DiffChunk, diffSequences } from "./sequence.js";

export interface LineDiff {
  /** Lines of `a` and `b`, each with its terminator. */
  a: string[];
  b: string[];
  /** Consecutive runs covering both inputs in order. */
  chunks: DiffChunk[];
  identical: boolean;
}

/** Line diff of two texts. */
export function diffLines(a: string, b: string): LineDiff {
  const aLines = splitLines(a);
  const bLines = splitLines(b);
  const table = new LineTable();
  const chunks = diffSequences(table.intern(aLines), table.intern(bLines));
  return { a: aLines, b: bLines, chunks, identical: chunks.every((c) => c.equal) };
}

export interface UnifiedDiffOptions {
  /** Lines of context around each change. Default 3. */
  context?: number;
  /** Names on the `---` / `+++` header lines. Default "a" and "b". */
  fromLabel?: string;
  toLabel?: string;
}

const NO_NEWLINE = "\\ No newline at end of file\n";

/**
 * GNU unified diff of two texts (the `unified` field of `GET /pages/:id/diff`).
 * Returns "" when the texts are identical.
 */
export function unifiedDiff(a: string, b: string, options: UnifiedDiffOptions = {}): string {
  const context = Math.max(0, options.context ?? 3);
  const d = diffLines(a, b);
  if (d.identical) return "";

  // Group changes whose surrounding context would touch or overlap.
  const changes = d.chunks.filter((c) => !c.equal);
  const hunks: DiffChunk[][] = [];
  for (const c of changes) {
    const group = hunks[hunks.length - 1];
    const last = group?.[group.length - 1];
    if (group && last && c.aStart - last.aEnd <= 2 * context) group.push(c);
    else hunks.push([c]);
  }

  let out = `--- ${options.fromLabel ?? "a"}\n+++ ${options.toLabel ?? "b"}\n`;
  for (const group of hunks) {
    const first = group[0] as DiffChunk;
    const last = group[group.length - 1] as DiffChunk;
    const aStart = Math.max(0, first.aStart - context);
    const bStart = first.bStart - (first.aStart - aStart);
    const aEnd = Math.min(d.a.length, last.aEnd + context);
    const bEnd = last.bEnd + (aEnd - last.aEnd);

    out += `@@ -${range(aStart, aEnd - aStart)} +${range(bStart, bEnd - bStart)} @@\n`;
    let ai = aStart;
    for (const c of group) {
      for (; ai < c.aStart; ai++) out += line(" ", d.a[ai] as string);
      for (let i = c.aStart; i < c.aEnd; i++) out += line("-", d.a[i] as string);
      for (let j = c.bStart; j < c.bEnd; j++) out += line("+", d.b[j] as string);
      ai = c.aEnd;
    }
    for (; ai < aEnd; ai++) out += line(" ", d.a[ai] as string);
  }
  return out;
}

/** `start,count` with GNU conventions: 1-based; count omitted when 1; empty ranges name the line before. */
function range(start: number, count: number): string {
  if (count === 0) return `${start},0`;
  if (count === 1) return `${start + 1}`;
  return `${start + 1},${count}`;
}

function line(prefix: string, text: string): string {
  return text.endsWith("\n") ? prefix + text : `${prefix}${text}\n${NO_NEWLINE}`;
}
