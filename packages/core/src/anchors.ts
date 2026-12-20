/**
 * Comment anchors (design §11.2, api/openapi.yaml › Anchor) and reaction
 * names (D32). Shared by the server (validation), the reader (making and
 * re-finding anchors) and the CLI (anchors in words). Anchors come from
 * pages and users: every field is checked by shape and size, nothing more.
 */

export const REACTIONS = [
  "+1",
  "-1",
  "heart",
  "tada",
  "laugh",
  "confused",
  "eyes",
  "rocket",
  "check",
] as const;
export type ReactionName = (typeof REACTIONS)[number];

/** How the reader draws each reaction. */
export const REACTION_EMOJI: Record<ReactionName, string> = {
  "+1": "👍",
  "-1": "👎",
  heart: "❤️",
  tada: "🎉",
  laugh: "😄",
  confused: "😕",
  eyes: "👀",
  rocket: "🚀",
  check: "✅",
};

export function isReactionName(v: unknown): v is ReactionName {
  return typeof v === "string" && (REACTIONS as readonly string[]).includes(v);
}

export const MAX_ANCHOR_BYTES = 4096;
export const MAX_COMMENT_BODY = 10_000;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PageAnchor {
  type: "page";
}
export interface TextAnchor {
  type: "text";
  quote: { exact: string; prefix?: string; suffix?: string };
  position?: { start: number; end: number };
  heading?: string;
}
export interface ElementAnchor {
  type: "element";
  css: string;
  tag: string;
  text?: string;
  rect?: Rect;
  heading?: string;
}
export interface ImageAnchor {
  type: "image";
  src: string;
  rect?: Rect;
}
export interface SlideAnchor {
  type: "slide";
  index: number;
  anchor?: TextAnchor | ElementAnchor | ImageAnchor;
}
export type Anchor = PageAnchor | TextAnchor | ElementAnchor | ImageAnchor | SlideAnchor;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.length >= min && v.length <= max;
const frac = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const int = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/** Only these keys, and every required one present. */
function keys(o: Obj, allowed: string[], required: string[]): boolean {
  return (
    Object.keys(o).every((k) => allowed.includes(k)) && required.every((k) => o[k] !== undefined)
  );
}

function rect(v: unknown): Rect | null {
  if (!isObj(v) || !keys(v, ["x", "y", "w", "h"], ["x", "y", "w", "h"])) return null;
  return frac(v.x) && frac(v.y) && frac(v.w) && frac(v.h)
    ? { x: v.x, y: v.y, w: v.w, h: v.h }
    : null;
}

function text(v: Obj): TextAnchor | null {
  if (!keys(v, ["type", "quote", "position", "heading"], ["type", "quote"])) return null;
  const q = v.quote;
  if (!isObj(q) || !keys(q, ["exact", "prefix", "suffix"], ["exact"])) return null;
  if (!str(q.exact, 1, 1000)) return null;
  if (q.prefix !== undefined && !str(q.prefix, 0, 32)) return null;
  if (q.suffix !== undefined && !str(q.suffix, 0, 32)) return null;
  const out: TextAnchor = { type: "text", quote: { exact: q.exact } };
  if (q.prefix !== undefined) out.quote.prefix = q.prefix as string;
  if (q.suffix !== undefined) out.quote.suffix = q.suffix as string;
  if (v.position !== undefined) {
    const p = v.position;
    if (!isObj(p) || !keys(p, ["start", "end"], ["start", "end"])) return null;
    if (!int(p.start, 1e9) || !int(p.end, 1e9) || p.end < p.start) return null;
    out.position = { start: p.start, end: p.end };
  }
  if (v.heading !== undefined) {
    if (!str(v.heading, 0, 200)) return null;
    out.heading = v.heading;
  }
  return out;
}

function element(v: Obj): ElementAnchor | null {
  if (!keys(v, ["type", "css", "tag", "text", "rect", "heading"], ["type", "css", "tag"]))
    return null;
  if (!str(v.css, 1, 500) || typeof v.tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(v.tag))
    return null;
  const out: ElementAnchor = { type: "element", css: v.css, tag: v.tag };
  if (v.text !== undefined) {
    if (!str(v.text, 0, 120)) return null;
    out.text = v.text;
  }
  if (v.rect !== undefined) {
    const r = rect(v.rect);
    if (!r) return null;
    out.rect = r;
  }
  if (v.heading !== undefined) {
    if (!str(v.heading, 0, 200)) return null;
    out.heading = v.heading;
  }
  return out;
}

function image(v: Obj): ImageAnchor | null {
  if (!keys(v, ["type", "src", "rect"], ["type", "src"]) || !str(v.src, 1, 2048)) return null;
  const out: ImageAnchor = { type: "image", src: v.src };
  if (v.rect !== undefined) {
    const r = rect(v.rect);
    if (!r) return null;
    out.rect = r;
  }
  return out;
}

function inner(v: unknown): TextAnchor | ElementAnchor | ImageAnchor | null {
  if (!isObj(v)) return null;
  if (v.type === "text") return text(v);
  if (v.type === "element") return element(v);
  if (v.type === "image") return image(v);
  return null;
}

/**
 * A well-formed anchor with unknown keys rejected, or null. Callers also cap
 * the JSON size at `MAX_ANCHOR_BYTES`.
 */
export function parseAnchor(v: unknown): Anchor | null {
  if (!isObj(v)) return null;
  switch (v.type) {
    case "page":
      return keys(v, ["type"], ["type"]) ? { type: "page" } : null;
    case "text":
    case "element":
    case "image":
      return inner(v);
    case "slide": {
      if (!keys(v, ["type", "index", "anchor"], ["type", "index"]) || !int(v.index, 9999))
        return null;
      const out: SlideAnchor = { type: "slide", index: v.index };
      if (v.anchor !== undefined) {
        const a = inner(v.anchor);
        if (!a) return null;
        out.anchor = a;
      }
      return out;
    }
    default:
      return null;
  }
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The anchor in words, for agents and terminals (§11.4). Quotes are page
 * text: callers that hand this to an agent wrap it as untrusted.
 */
export function describeAnchor(a: Anchor): string {
  const under = (h?: string) => (h ? ` under heading "${clip(h, 80)}"` : "");
  switch (a.type) {
    case "page":
      return "on the whole page";
    case "text":
      return `on text "${clip(a.quote.exact, 200)}"${under(a.heading)}`;
    case "element":
      return `on element <${a.tag}>${a.text ? ` "${clip(a.text, 80)}"` : ""}${under(a.heading)}`;
    case "image":
      return a.rect
        ? `on region ${pct(a.rect.w)}×${pct(a.rect.h)} at (${pct(a.rect.x)}, ${pct(a.rect.y)}) of image ${clip(a.src, 120)}`
        : `on image ${clip(a.src, 120)}`;
    case "slide":
      return `on slide ${a.index + 1}${a.anchor ? `, ${describeAnchor(a.anchor)}` : ""}`;
  }
}
