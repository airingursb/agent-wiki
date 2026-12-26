/**
 * The bridge protocol (design §8.4): JSON messages `{ awiki: 1, type, … }`
 * between the bridge script inside the sandboxed page and the reader shell.
 *
 * Everything that arrives from the iframe is untrusted: author scripts run in
 * the same document as the bridge and can post any message they like. The
 * shell therefore validates every field here, keeps only what it needs, and
 * never performs a write because of a message (D11).
 */
import { type Anchor, parseAnchor, type TextAnchor } from "@awiki/core/anchors";

export const PROTOCOL_VERSION = 1;

/** Limits on what the shell accepts from a page. Anything larger is dropped. */
export const LIMITS = {
  headings: 500,
  headingText: 300,
  headingId: 200,
  /** Largest document height or offset accepted, in CSS px. */
  px: 10_000_000,
  /** Comment threads the shell asks the bridge to find. */
  threads: 500,
  slides: 500,
  slideTitle: 200,
  slideNotes: 10_000,
  /** A short line in words: what broke in an app, the text of a picked part. */
  line: 300,
} as const;

/** A box in the iframe's viewport, in CSS px. */
export interface ViewRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A thread the shell asks the bridge to find and highlight (§11.3). */
export interface HighlightItem {
  id: string;
  anchor: Anchor;
  resolved: boolean;
}

export interface Heading {
  id: string;
  text: string;
  /** 1–6, from h1–h6. */
  level: number;
  /** Offset of the heading from the top of the document, in CSS px. */
  top: number;
}

/** One slide of a deck (§14.3). `notes` is the text of its `aside.notes`, for the presenter. */
export interface Slide {
  title: string;
  notes: string;
}

/** A part of the page the reader picked to comment on (§11.1). */
export interface PickedPart {
  anchor: Anchor;
  /** Can it still be made wider, or narrower again? */
  wider: boolean;
  narrower: boolean;
}

/** Keys the bridge passes on while a deck is presented or a part is being picked. */
export const PASSED_KEYS = [
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Enter",
  "Escape",
  "c",
  "g",
  "s",
] as const;
export type PassedKey = (typeof PASSED_KEYS)[number];

export function passedKey(key: string): PassedKey | null {
  const k = key.length === 1 ? key.toLowerCase() : key;
  return PASSED_KEYS.find((p) => p === k) ?? null;
}

/** Messages from the bridge to the shell. */
export type BridgeMessage =
  | { type: "ready" }
  | { type: "headings"; items: Heading[] }
  | { type: "height"; px: number }
  | { type: "scroll"; y: number }
  /** The reader selected text (anchor) or cleared the selection (null). Added with comments (D32). */
  | { type: "selection"; anchor: TextAnchor | null; rect: ViewRect | null }
  /** Where the highlighted threads are now: `top` in document px; `missing` are orphaned. */
  | { type: "anchors"; found: { id: string; top: number; slide?: number }[]; missing: string[] }
  /** The reader clicked a highlight. */
  | { type: "thread-click"; id: string }
  /** The deck's slides, in order. Not sent for other pages. Added with v0.4. */
  | { type: "slides"; items: Slide[] }
  /** The slide on screen changed. */
  | { type: "slide"; index: number }
  /** A key the shell handles while presenting or picking; focus is in the page then. */
  | { type: "key"; key: PassedKey }
  /** The pointer moved over the page while presenting. */
  | { type: "activity" }
  /** The reader picked a part of the page, or let go of it (null). */
  | { type: "picked"; part: PickedPart | null }
  /** A script or a file of the page failed before it showed anything (§14.4). */
  | { type: "broken"; what: "error" | "file"; text: string }
  /** The page has something to show. */
  | { type: "shown" };

/** Messages from the shell to the bridge. */
export type ShellMessage =
  | { type: "scroll-to"; id: string }
  /** Scroll the page by `dy` CSS pixels (wheel over the TOC rail). Added after v0.1. */
  | { type: "scroll-by"; dy: number }
  /** Ask the bridge to send `headings` and `height` again, even if unchanged. */
  | { type: "report" }
  /** Find these threads in the page and highlight the open ones (replaces the last list). */
  | { type: "highlight"; items: HighlightItem[] }
  /** Scroll to a thread's highlight and emphasise it; null clears the emphasis. */
  | { type: "focus"; id: string | null }
  /** Drop the reader's text selection (after a comment is posted or cancelled). */
  | { type: "clear-selection" }
  /** Scroll to a slide, or show it when presenting. */
  | { type: "slide-to"; index: number }
  /** Show one slide at a time, filling the frame; null goes back to the whole page. */
  | { type: "present"; index: number | null }
  /** Print the page from this browser. */
  | { type: "print" }
  /** Let the reader pick a part of the page to comment on, or stop. */
  | { type: "pick"; on: boolean }
  /** The picked part becomes what is around it, or goes back in. */
  | { type: "pick-step"; to: "wider" | "narrower" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length <= max;
}

export function isSlideIndex(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v < LIMITS.slides;
}

function isPx(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= LIMITS.px;
}

/** Largest single `scroll-by` step the bridge honours, in CSS px. */
export const MAX_SCROLL_STEP = 10_000;

/** A `scroll-by` delta the bridge will act on: finite and at most one screenful-ish step. */
export function isScrollDelta(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_SCROLL_STEP;
}

/** Ids the shell will ever send back: plain characters, no control or whitespace runs. */
const ID_PATTERN = /^[A-Za-z0-9_\-:.\u00A0-\uFFFF]+$/;

export function isHeadingId(v: unknown): v is string {
  return (
    typeof v === "string" && v.length > 0 && v.length <= LIMITS.headingId && ID_PATTERN.test(v)
  );
}

function parseHeading(v: unknown): Heading | null {
  if (!isRecord(v)) return null;
  const { id, text, level, top } = v;
  if (!isHeadingId(id)) return null;
  if (typeof text !== "string" || text.length > LIMITS.headingText) return null;
  if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 6) return null;
  if (!isPx(top)) return null;
  // Collapse whitespace; the text is shown as plain text only.
  return { id, text: text.replace(/\s+/g, " ").trim(), level, top };
}

/**
 * Validates data received from the iframe. Returns null for anything that is
 * not exactly a well-formed bridge message. Unknown fields are dropped.
 */
export function parseBridgeMessage(data: unknown): BridgeMessage | null {
  if (!isRecord(data) || data.awiki !== PROTOCOL_VERSION || typeof data.type !== "string") {
    return null;
  }
  switch (data.type) {
    case "ready":
      return { type: "ready" };
    case "height":
      return isPx(data.px) ? { type: "height", px: data.px } : null;
    case "scroll":
      return isPx(data.y) ? { type: "scroll", y: data.y } : null;
    case "headings": {
      const items = data.items;
      if (!Array.isArray(items) || items.length > LIMITS.headings) return null;
      const out: Heading[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        const h = parseHeading(item);
        if (!h || seen.has(h.id)) return null;
        seen.add(h.id);
        out.push(h);
      }
      return { type: "headings", items: out };
    }
    case "selection":
      return parseSelection(data);
    case "anchors":
      return parseAnchors(data);
    case "slides": {
      const items = data.items;
      if (!Array.isArray(items) || items.length > LIMITS.slides) return null;
      const out: Slide[] = [];
      for (const s of items) {
        if (!isRecord(s) || !isText(s.title, LIMITS.slideTitle)) return null;
        if (!isText(s.notes, LIMITS.slideNotes)) return null;
        out.push({ title: s.title, notes: s.notes });
      }
      return { type: "slides", items: out };
    }
    case "slide":
      return isSlideIndex(data.index) ? { type: "slide", index: data.index } : null;
    case "key": {
      const key = typeof data.key === "string" ? passedKey(data.key) : null;
      return key ? { type: "key", key } : null;
    }
    case "activity":
      return { type: "activity" };
    case "shown":
      return { type: "shown" };
    case "broken":
      return (data.what === "error" || data.what === "file") && isText(data.text, LIMITS.line)
        ? { type: "broken", what: data.what, text: data.text }
        : null;
    case "picked": {
      if (data.part === null) return { type: "picked", part: null };
      if (!isRecord(data.part)) return null;
      const { wider, narrower } = data.part;
      const anchor = parseAnchor(data.part.anchor);
      if (!anchor || anchor.type === "page" || anchor.type === "text") return null;
      return {
        type: "picked",
        part: { anchor, wider: wider === true, narrower: narrower === true },
      };
    }
    case "thread-click":
      return isCommentId(data.id) ? { type: "thread-click", id: data.id } : null;
    default:
      return null;
  }
}

const COMMENT_ID = /^cm_[0-9a-hjkmnp-tv-z]{12}$/;

export function isCommentId(v: unknown): v is string {
  return typeof v === "string" && COMMENT_ID.test(v);
}

function isCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= LIMITS.px;
}

function parseRect(v: unknown): ViewRect | null {
  if (!isRecord(v)) return null;
  const { x, y, w, h } = v;
  return isCoord(x) && isCoord(y) && isPx(w) && isPx(h) ? { x, y, w, h } : null;
}

function parseSelection(data: Record<string, unknown>): BridgeMessage | null {
  if (data.anchor === null) return { type: "selection", anchor: null, rect: null };
  const anchor = parseAnchor(data.anchor);
  const rect = parseRect(data.rect);
  if (anchor?.type !== "text" || !rect) return null;
  return { type: "selection", anchor, rect };
}

function parseAnchors(data: Record<string, unknown>): BridgeMessage | null {
  const { found, missing } = data;
  if (!Array.isArray(found) || !Array.isArray(missing)) return null;
  if (found.length + missing.length > LIMITS.threads) return null;
  const f: { id: string; top: number; slide?: number }[] = [];
  for (const item of found) {
    if (!isRecord(item) || !isCommentId(item.id) || !isPx(item.top)) return null;
    const slide = isSlideIndex(item.slide) ? { slide: item.slide } : {};
    f.push({ id: item.id, top: item.top, ...slide });
  }
  if (!missing.every(isCommentId)) return null;
  return { type: "anchors", found: f, missing: missing as string[] };
}

/** Validates a shell message on the bridge side (the parent is trusted less than fully). */
export function parseHighlightItems(v: unknown): HighlightItem[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.threads) return null;
  const out: HighlightItem[] = [];
  for (const item of v) {
    if (!isRecord(item) || !isCommentId(item.id) || typeof item.resolved !== "boolean") return null;
    const anchor = parseAnchor(item.anchor);
    if (!anchor) return null;
    out.push({ id: item.id, anchor, resolved: item.resolved });
  }
  return out;
}

/** Minimal shape of a `message` event, so tests can build them without a browser. */
export interface MessageLike {
  source: unknown;
  data: unknown;
}

/**
 * Accepts a message only when it comes from the shell's own iframe window and
 * parses as a bridge message. `frameWindow` is `iframe.contentWindow` at the
 * time the event arrives (null before the frame exists).
 */
export function acceptMessage(event: MessageLike, frameWindow: unknown): BridgeMessage | null {
  if (frameWindow === null || frameWindow === undefined || event.source !== frameWindow) {
    return null;
  }
  return parseBridgeMessage(event.data);
}

/** Builds a message for the bridge. The shell only ever sends these. */
export function shellMessage(msg: ShellMessage): { awiki: 1 } & ShellMessage {
  return { awiki: PROTOCOL_VERSION, ...msg };
}
