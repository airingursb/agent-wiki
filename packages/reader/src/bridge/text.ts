/**
 * The page's text as one string, with a map back to DOM text nodes, so
 * anchors can use offsets in "the document's text content" (§11.2) and be
 * found again in later versions (§11.3).
 */
import type { TextAnchor } from "@awiki/core/anchors";

const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA"]);

export interface TextIndex {
  text: string;
  nodes: Text[];
  starts: number[];
}

export function buildIndex(doc: Document): TextIndex {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const root = doc.body ?? doc.documentElement;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */, {
    acceptNode(n) {
      for (let p = n.parentElement; p && p !== root; p = p.parentElement) {
        if (SKIP.has(p.tagName)) return 2; // FILTER_REJECT
      }
      return 1; // FILTER_ACCEPT
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    nodes.push(t);
    starts.push(text.length);
    text += t.data;
  }
  return { text, nodes, starts };
}

/** The text offset of a DOM boundary point (as in a Range start or end). */
export function offsetOf(index: TextIndex, node: Node, offset: number): number {
  const i = index.nodes.indexOf(node as Text);
  if (i >= 0) return (index.starts[i] as number) + Math.min(offset, (node as Text).data.length);
  // An element boundary: the first indexed text node at or after it.
  const doc = node.ownerDocument;
  if (!doc) return index.text.length;
  const r = doc.createRange();
  r.setStart(node, offset);
  for (let k = 0; k < index.nodes.length; k++) {
    if (r.comparePoint(index.nodes[k] as Text, 0) >= 0) return index.starts[k] as number;
  }
  return index.text.length;
}

function pointAt(index: TextIndex, at: number, end: boolean): [Text, number] | null {
  const { nodes, starts } = index;
  for (let k = 0; k < nodes.length; k++) {
    const s = starts[k] as number;
    const len = (nodes[k] as Text).data.length;
    // A start sits in the node that has its next character; an end may sit at a node's end.
    if (end ? at > s && at <= s + len : at >= s && at < s + len) return [nodes[k] as Text, at - s];
  }
  return null;
}

/** A live Range over text offsets [start, end). */
export function rangeAt(doc: Document, index: TextIndex, start: number, end: number): Range | null {
  const a = pointAt(index, start, false);
  const b = pointAt(index, end, true);
  if (!a || !b) return null;
  const r = doc.createRange();
  r.setStart(a[0], a[1]);
  r.setEnd(b[0], b[1]);
  return r;
}

/** Text of the nearest h1–h6 before `node`, for anchors and humans. */
export function headingBefore(doc: Document, node: Node): string | undefined {
  let found: Element | undefined;
  for (const h of doc.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    // 4 = Node.DOCUMENT_POSITION_FOLLOWING
    if (h.compareDocumentPosition(node) & 4 /* FOLLOWING */) found = h;
    else break;
  }
  const t = found?.textContent?.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 200) : undefined;
}

export const MAX_QUOTE = 1000;
const CONTEXT = 32;

/** A text anchor for a selection, or null when it selects no visible text. */
export function textAnchor(doc: Document, index: TextIndex, range: Range): TextAnchor | null {
  const start = offsetOf(index, range.startContainer, range.startOffset);
  let end = offsetOf(index, range.endContainer, range.endOffset);
  if (end - start > MAX_QUOTE) end = start + MAX_QUOTE;
  const exact = index.text.slice(start, end);
  if (end <= start || exact.trim() === "") return null;
  const anchor: TextAnchor = {
    type: "text",
    quote: {
      exact,
      prefix: index.text.slice(Math.max(0, start - CONTEXT), start),
      suffix: index.text.slice(end, end + CONTEXT),
    },
    position: { start, end },
  };
  const heading = headingBefore(doc, range.startContainer);
  if (heading) anchor.heading = heading;
  return anchor;
}

function occurrences(text: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(needle); i >= 0 && out.length < 1000; i = text.indexOf(needle, i + 1))
    out.push(i);
  return out;
}

const nearest = (list: number[], to: number) =>
  list.reduce((best, i) => (Math.abs(i - to) < Math.abs(best - to) ? i : best));

/** `text` with whitespace runs collapsed, and where each character came from. */
function collapse(text: string): { text: string; from: number[] } {
  let out = "";
  const from: number[] = [];
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (/\s/.test(ch)) {
      if (space) continue;
      space = true;
      out += " ";
    } else {
      space = false;
      out += ch;
    }
    from.push(i);
  }
  return { text: out, from };
}

/**
 * Finds a text anchor in this version (§11.3): the quote with its context,
 * then the quote nearest its old position, then the quote ignoring changes
 * in whitespace. Null means orphaned.
 */
export function locateText(index: TextIndex, a: TextAnchor): { start: number; end: number } | null {
  const { exact, prefix = "", suffix = "" } = a.quote;
  const near = a.position?.start ?? 0;
  const full = occurrences(index.text, prefix + exact + suffix);
  if (full.length) {
    const s = nearest(full, near - prefix.length) + prefix.length;
    return { start: s, end: s + exact.length };
  }
  const bare = occurrences(index.text, exact);
  if (bare.length) {
    const s = nearest(bare, near);
    return { start: s, end: s + exact.length };
  }
  const hay = collapse(index.text);
  const needle = collapse(exact).text.trim();
  if (!needle) return null;
  const loose = occurrences(hay.text, needle);
  if (!loose.length) return null;
  const n = nearest(
    loose,
    hay.from.findIndex((i) => i >= near),
  );
  const start = hay.from[n] as number;
  const end = (hay.from[n + needle.length - 1] as number) + 1;
  return { start, end };
}
