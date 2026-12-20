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

/** Messages from the bridge to the shell. */
export type BridgeMessage =
  | { type: "ready" }
  | { type: "headings"; items: Heading[] }
  | { type: "height"; px: number }
  | { type: "scroll"; y: number }
  /** The reader selected text (anchor) or cleared the selection (null). Added with comments (D32). */
  | { type: "selection"; anchor: TextAnchor | null; rect: ViewRect | null }
  /** Where the highlighted threads are now: `top` in document px; `missing` are orphaned. */
  | { type: "anchors"; found: { id: string; top: number }[]; missing: string[] }
  /** The reader clicked a highlight. */
  | { type: "thread-click"; id: string };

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
  | { type: "clear-selection" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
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
  const f: { id: string; top: number }[] = [];
  for (const item of found) {
    if (!isRecord(item) || !isCommentId(item.id) || !isPx(item.top)) return null;
    f.push({ id: item.id, top: item.top });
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
