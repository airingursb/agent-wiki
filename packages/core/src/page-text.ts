/**
 * A stored page body as the text its readers see, with a map back to the
 * source, for finding anchors without a browser: the server's
 * `found_in_live` hint and the CLI's `comments --file` (§11.3, §11.4, D17).
 * Text nodes are joined as the bridge joins them, so quotes match the same way.
 */
import { Parser } from "htmlparser2";
import type { Anchor, ElementAnchor, TextAnchor } from "./anchors.js";
import { type SearchBudget, type Span, TextFinder } from "./find-text.js";
import type { PageKind } from "./rendition/types.js";

/** What the bridge leaves out, plus the head: it only reads `<body>`. */
const SKIP = new Set(["head", "title", "script", "style", "noscript", "template", "textarea"]);
const DIAGRAM = /(?:^|\s)mermaid(?:\s|$)/;
const DATA_SCRIPT = /^(application\/(ld\+)?json|text\/plain)$/i;

interface Piece {
  /** Offset in the text, and of its source. */
  at: number;
  source: number;
  length: number;
  sourceEnd: number;
}
interface PageElement {
  tag: string;
  text: Span;
  source: Span;
}

export interface PageText {
  finder: TextFinder;
  pieces: Piece[];
  elements: PageElement[];
  images: { src: string; source: Span }[];
  /** The page runs scripts or has diagrams (§14.2), so its text may differ from what is stored. */
  scripted: boolean;
}

/** Null for web apps: their entry file says nothing about what they show. */
export function pageText(kind: PageKind, body: string): PageText | null {
  if (kind === "app") return null;
  if (kind === "md") {
    // Markdown pages are shown as their source (content origin).
    const all = { at: 0, source: 0, length: body.length, sourceEnd: body.length };
    return {
      finder: new TextFinder(body),
      pieces: [all],
      elements: [],
      images: [],
      scripted: false,
    };
  }
  const parts: string[] = [];
  const pieces: Piece[] = [];
  const elements: PageElement[] = [];
  const images: PageText["images"] = [];
  const open: PageElement[] = [];
  let length = 0;
  let skipping = 0;
  let scripted = false;
  const parser = new Parser({
    onopentag(tag, attribs) {
      const source = { start: parser.startIndex, end: parser.endIndex + 1 };
      if (tag === "script" && !DATA_SCRIPT.test(attribs.type ?? "")) scripted = true;
      if (DIAGRAM.test(attribs.class ?? "") || attribs["data-awiki-mermaid"] !== undefined)
        scripted = true;
      if (SKIP.has(tag)) skipping++;
      if (tag === "img" && attribs.src) images.push({ src: attribs.src, source });
      open.push({ tag, text: { start: length, end: length }, source });
    },
    ontext(data) {
      if (skipping) return;
      pieces.push({
        at: length,
        source: parser.startIndex,
        length: data.length,
        sourceEnd: parser.endIndex + 1,
      });
      parts.push(data);
      length += data.length;
    },
    onclosetag(tag) {
      const el = open.pop();
      if (!el) return;
      if (SKIP.has(tag)) skipping--;
      el.text.end = length;
      el.source.end = Math.max(el.source.end, parser.endIndex + 1);
      if (!skipping) elements.push(el);
    },
  });
  parser.end(body);
  return { finder: new TextFinder(parts.join("")), pieces, elements, images, scripted };
}

function pieceAt(pieces: Piece[], at: number): Piece | undefined {
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((pieces[mid] as Piece).at <= at) lo = mid;
    else hi = mid - 1;
  }
  return pieces[lo];
}

/** Text offsets → source offsets. */
function sourceOf(page: PageText, s: Span): Span | null {
  const point = (at: number) => {
    const p = pieceAt(page.pieces, at);
    return p && Math.min(p.source + (at - p.at), p.sourceEnd);
  };
  const start = point(s.start);
  const last = point(s.end - 1);
  return start === undefined || last === undefined ? null : { start, end: last + 1 };
}

function findText(page: PageText, a: TextAnchor, budget: SearchBudget): Span | null | undefined {
  budget.exhausted = false;
  const s = page.finder.find(a, budget);
  if (s) return sourceOf(page, s) ?? undefined;
  return budget.exhausted ? undefined : null;
}

/** The smallest element of the anchor's tag that starts with its text. */
function findElement(page: PageText, a: ElementAnchor): Span | null | undefined {
  const want = a.text?.replace(/\s+/g, " ").trim();
  if (!want) return undefined; // Only the selector to go by, and that needs a DOM.
  let best: PageElement | null = null;
  for (const el of page.elements) {
    if (el.tag !== a.tag) continue;
    const size = el.text.end - el.text.start;
    if (size < want.length || (best && size >= best.text.end - best.text.start)) continue;
    // Whitespace runs make the source longer than the wanted text; look a little further.
    const head = page.finder.text.slice(el.text.start, Math.min(el.text.end, el.text.start + 4000));
    if (head.replace(/\s+/g, " ").trim().startsWith(want)) best = el;
  }
  return best ? best.source : null;
}

export interface AnchorHint {
  /** Still there; null when the stored source can't tell. */
  found: boolean | null;
  /** Where in the source, when known. */
  source: Span | null;
}

/** Whether an anchor is still in this page, judged from its source (D17). */
export function hintAnchor(
  page: PageText | null,
  anchor: Anchor,
  budget: SearchBudget,
): AnchorHint {
  if (anchor.type === "page") return { found: true, source: null };
  const a = anchor.type === "slide" ? anchor.anchor : anchor;
  if (!page || !a) return { found: null, source: null };
  const hit =
    a.type === "text"
      ? findText(page, a, budget)
      : a.type === "element"
        ? findElement(page, a)
        : (page.images.find((i) => i.src === a.src)?.source ?? null);
  if (hit) return { found: true, source: hit };
  return { found: hit === undefined || page.scripted ? null : false, source: null };
}

/** 1-based line numbers of a source span. */
export function linesOf(source: string, s: Span): { start: number; end: number } {
  const count = (from: number, to: number) => {
    let n = 0;
    for (let i = source.indexOf("\n", from); i >= 0 && i < to; i = source.indexOf("\n", i + 1)) n++;
    return n;
  };
  const start = 1 + count(0, s.start);
  return { start, end: start + count(s.start, Math.max(s.start, s.end - 1)) };
}
