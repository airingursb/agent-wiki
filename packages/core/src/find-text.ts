/**
 * Finding a quote again in a later version (§11.3, D17). Shared by the bridge
 * (real DOM text), the server (`found_in_live`) and the CLI (`comments
 * --file`), so all three agree on what "still there" means. No imports beyond
 * anchor types: the bridge bundles this file.
 *
 * Order: the quote with its context, the quote nearest its old position, the
 * quote ignoring whitespace changes, then the closest text within 20% edits.
 */
import type { TextAnchor } from "./anchors.js";

export interface Span {
  start: number;
  end: number;
}

/** Work left for fuzzy search, shared by several searches. One step is one text character × 32 quote characters. */
export interface SearchBudget {
  steps: number;
  /** Set when a search was skipped: its "not found" means "don't know". */
  exhausted: boolean;
}

/** For all threads of a page together: 0.1–0.3 s of work, in the reader's tab or on the server. */
export const PAGE_SEARCH_STEPS = 30_000_000;

export const searchBudget = (steps = PAGE_SEARCH_STEPS): SearchBudget => ({
  steps,
  exhausted: false,
});

/** Share of the quote that may differ in a fuzzy match (§11.3). */
export const MAX_EDIT_RATIO = 0.2;
/** Shorter quotes only match fuzzily next to unchanged context: "p95 ms" is close to too much. */
const SHORT_QUOTE = 16;
const CONTEXT_CHECK = 8;
const MAX_HITS = 1000;

function occurrences(text: string, needle: string): number[] {
  const out: number[] = [];
  for (
    let i = text.indexOf(needle);
    i >= 0 && out.length < MAX_HITS;
    i = text.indexOf(needle, i + 1)
  )
    out.push(i);
  return out;
}

const nearest = (list: number[], to: number) =>
  list.reduce((best, i) => (Math.abs(i - to) < Math.abs(best - to) ? i : best));

/** `text` with whitespace runs collapsed, and where each character came from. */
function collapse(text: string): { text: string; from: number[] } {
  const parts: string[] = [];
  const from: number[] = [];
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (/\s/.test(ch)) {
      if (space) continue;
      space = true;
      parts.push(" ");
    } else {
      space = false;
      parts.push(ch);
    }
    from.push(i);
  }
  return { text: parts.join(""), from };
}

/**
 * Where `needle` ends in `text` with the fewest edits, at most `max`: every
 * end that ties for the minimum. Myers' bit-parallel algorithm in blocks of 32
 * (the block form of bitap), so a 1,000-character quote costs 32 operations
 * per character of text, whatever `max` is.
 */
export function closestEnds(
  text: string,
  needle: string,
  max: number,
): { edits: number; ends: number[] } | null {
  const m = needle.length;
  const blocks = Math.ceil(m / 32);
  const eq = new Map<number, Int32Array>();
  for (let i = 0; i < m; i++) {
    const code = needle.charCodeAt(i);
    let bits = eq.get(code);
    if (!bits) {
      bits = new Int32Array(blocks);
      eq.set(code, bits);
    }
    bits[i >> 5] = (bits[i >> 5] as number) | (1 << (i & 31));
  }
  const none = new Int32Array(blocks);
  const pv = new Int32Array(blocks).fill(-1);
  const mv = new Int32Array(blocks);
  const lastBit = 1 << ((m - 1) & 31);
  let score = m;
  let best = max;
  let ends: number[] = [];
  for (let j = 0; j < text.length; j++) {
    const row = eq.get(text.charCodeAt(j)) ?? none;
    let carry = 0;
    for (let b = 0; b < blocks; b++) {
      const p = pv[b] as number;
      const n = mv[b] as number;
      let e = row[b] as number;
      const xv = e | n;
      if (carry < 0) e |= 1;
      const xh = (((e & p) + p) ^ p) | e;
      let ph = n | ~(xh | p);
      let mh = p & xh;
      const top = b === blocks - 1 ? lastBit : 1 << 31;
      const out = ph & top ? 1 : mh & top ? -1 : 0;
      ph <<= 1;
      mh <<= 1;
      if (carry < 0) mh |= 1;
      else if (carry > 0) ph |= 1;
      pv[b] = mh | ~(xv | ph);
      mv[b] = ph & xv;
      carry = out;
    }
    score += carry;
    if (score < best) {
      best = score;
      ends = [j + 1];
    } else if (score === best && ends.length < MAX_HITS) {
      ends.push(j + 1);
    }
  }
  return ends.length ? { edits: best, ends } : null;
}

/** The start of the best match of `needle` that ends at `end`. */
function startOf(text: string, needle: string, end: number, edits: number): number {
  const from = Math.max(0, end - needle.length - edits);
  const width = end - from;
  // Row i: edits to turn needle[0..i) into text[start..j), and that start.
  let cost = new Int32Array(width + 1);
  let start = Int32Array.from({ length: width + 1 }, (_, j) => j);
  for (let i = 1; i <= needle.length; i++) {
    const nextCost = new Int32Array(width + 1);
    const nextStart = new Int32Array(width + 1);
    nextCost[0] = i;
    for (let j = 1; j <= width; j++) {
      const same = needle.charCodeAt(i - 1) === text.charCodeAt(from + j - 1);
      const swap = (cost[j - 1] as number) + (same ? 0 : 1);
      const drop = (cost[j] as number) + 1;
      const add = (nextCost[j - 1] as number) + 1;
      const c = Math.min(swap, drop, add);
      nextCost[j] = c;
      nextStart[j] = (
        c === swap ? start[j - 1] : c === drop ? start[j] : nextStart[j - 1]
      ) as number;
    }
    cost = nextCost;
    start = nextStart;
  }
  return from + (start[width] as number);
}

const WORD = /[A-Za-z0-9_\u00c0-\u024f]/;

/**
 * Grows a match to whole words, by at most `by` characters a side, where the
 * quote's own first or last character is gone. An edge that is intact stays:
 * the text of neighbouring elements has nothing between it ("Latencyp99 …"),
 * so growing there would run into the heading above.
 */
function wholeWords(text: string, needle: string, s: Span, by: number): Span {
  let { start, end } = s;
  const inside = (i: number) => WORD.test(text[i - 1] ?? "") && WORD.test(text[i] ?? "");
  if (text[start] !== needle[0]) for (let n = 0; n < by && inside(start); n++) start--;
  if (text[end - 1] !== needle.at(-1)) for (let n = 0; n < by && inside(end); n++) end++;
  return { start, end };
}

/** One text, searched for any number of anchors. */
export class TextFinder {
  private loose: { text: string; from: number[] } | undefined;

  constructor(readonly text: string) {}

  /** Where the anchor's quote is now, or null: orphaned (or skipped, see `budget`). */
  find(a: TextAnchor, budget?: SearchBudget): Span | null {
    const { exact, prefix = "", suffix = "" } = a.quote;
    const near = a.position?.start ?? 0;
    const full = occurrences(this.text, prefix + exact + suffix);
    if (full.length) {
      const start = nearest(full, near - prefix.length) + prefix.length;
      return { start, end: start + exact.length };
    }
    const bare = occurrences(this.text, exact);
    if (bare.length) {
      const start = nearest(bare, near);
      return { start, end: start + exact.length };
    }

    this.loose ??= collapse(this.text);
    const hay = this.loose;
    const needle = collapse(exact).text.trim();
    if (!needle || !hay.text) return null;
    // The old position, in collapsed text; past the end when the page got shorter.
    const after = hay.from.findIndex((i) => i >= near);
    const at = after < 0 ? hay.text.length : after;
    const same = occurrences(hay.text, needle);
    const hit = same.length
      ? { start: nearest(same, at), end: nearest(same, at) + needle.length }
      : this.fuzzy(hay.text, needle, collapse(prefix).text, collapse(suffix).text, at, budget);
    if (!hit) return null;
    return {
      start: hay.from[hit.start] as number,
      end: (hay.from[hit.end - 1] as number) + 1,
    };
  }

  private fuzzy(
    text: string,
    needle: string,
    prefix: string,
    suffix: string,
    near: number,
    budget?: SearchBudget,
  ): Span | null {
    const max = Math.floor(needle.length * MAX_EDIT_RATIO);
    if (max === 0) return null;
    if (budget) {
      const steps = text.length * Math.ceil(needle.length / 32);
      if (steps > budget.steps) {
        budget.exhausted = true;
        return null;
      }
      budget.steps -= steps;
    }
    const close = closestEnds(text, needle, max);
    if (!close) return null;
    const before = prefix.trimEnd().slice(-CONTEXT_CHECK);
    const behind = suffix.trimStart().slice(0, CONTEXT_CHECK);
    /** How many sides still have the text they had when the comment was made. */
    const context = (s: Span) =>
      (before && text.slice(0, s.start).trimEnd().endsWith(before) ? 1 : 0) +
      (behind &&
      text
        .slice(s.end, s.end + CONTEXT_CHECK + 1)
        .trimStart()
        .startsWith(behind)
        ? 1
        : 0);
    /** Ends that still are what they were: "…cache." rather than "…cache. More". */
    const edges = (s: Span) =>
      (text[s.start] === needle[0] ? 1 : 0) + (text[s.end - 1] === needle.at(-1) ? 1 : 0);
    let best: { span: Span; rank: [number, number, number] } | null = null;
    // Nearest first, and only a few: finding each start costs a small table.
    const ends = [...close.ends].sort(
      (a, b) => Math.abs(a - needle.length - near) - Math.abs(b - needle.length - near),
    );
    for (const end of ends.slice(0, 20)) {
      const start = startOf(text, needle, end, close.edits);
      if (end <= start) continue;
      const span = wholeWords(text, needle, { start, end }, max);
      const rank: [number, number, number] = [context(span), edges(span), -Math.abs(start - near)];
      const by = best ? rank.findIndex((r, i) => r !== best?.rank[i]) : 0;
      if (!best || (by >= 0 && (rank[by] as number) > (best.rank[by] as number)))
        best = { span, rank };
    }
    if (!best || (needle.length < SHORT_QUOTE && best.rank[0] === 0)) return null;
    return best.span;
  }
}
