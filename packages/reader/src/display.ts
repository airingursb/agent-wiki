import type { Heading } from "./protocol.js";

/**
 * Display settings (design §8.5), stored as `pages.display`. The shell gets
 * them as untrusted JSON and falls back to defaults for anything unknown.
 */
export interface DisplaySettings {
  header: "full" | "float" | "none";
  toc: "auto" | "on" | "off";
  meta: "on" | "off";
  /** `readonly`: threads are shown, nobody can add to them (D32). */
  comments: "on" | "readonly" | "off";
  /** The presenter bar: `auto` for decks, `on` also for slides a script makes (§14.3). */
  present: "auto" | "on" | "off";
}

export const DEFAULT_DISPLAY: DisplaySettings = {
  header: "full",
  toc: "auto",
  meta: "on",
  comments: "on",
  present: "auto",
};

/** With `toc: "auto"`, the TOC shows once a page has at least this many headings. */
export const TOC_AUTO_MIN_HEADINGS = 3;

function pick<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

export function parseDisplay(raw: unknown): DisplaySettings {
  const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    header: pick(r.header, ["full", "float", "none"], DEFAULT_DISPLAY.header),
    toc: pick(r.toc, ["auto", "on", "off"], DEFAULT_DISPLAY.toc),
    meta: pick(r.meta, ["on", "off"], DEFAULT_DISPLAY.meta),
    comments: pick(r.comments, ["on", "readonly", "off"], DEFAULT_DISPLAY.comments),
    present: pick(r.present, ["auto", "on", "off"], DEFAULT_DISPLAY.present),
  };
}

export function showToc(display: DisplaySettings, headingCount: number): boolean {
  if (display.toc === "on") return headingCount > 0;
  if (display.toc === "off") return false;
  return headingCount >= TOC_AUTO_MIN_HEADINGS;
}

export interface TocItem {
  id: string;
  text: string;
  /** 0-based indent: the shallowest heading level on the page is 0. */
  depth: number;
}

/** Flat TOC entries, indented relative to the shallowest heading. Empty headings are skipped. */
export function tocItems(headings: readonly Heading[]): TocItem[] {
  const visible = headings.filter((h) => h.text !== "");
  if (visible.length === 0) return [];
  const min = Math.min(...visible.map((h) => h.level));
  return visible.map((h) => ({ id: h.id, text: h.text, depth: Math.min(h.level - min, 3) }));
}

/** Hover delays for opening and closing the TOC popover (ms). */
export const TOC_OPEN_DELAY_MS = 60;
export const TOC_CLOSE_DELAY_MS = 240;
/** Below this viewport width the TOC stays a rail: no popover column to pin into. */
export const TOC_PIN_MIN_WIDTH = 720;
/** localStorage key remembering a pinned TOC, for every page in this browser. */
export const TOC_PINNED_KEY = "awiki.toc.pinned";

/**
 * Which TOC entry a point on the rail stands for, when scrubbing: the rail is
 * split into `count` equal bands, and points above or below it clamp.
 */
export function railIndexAt(offsetY: number, height: number, count: number): number {
  if (count <= 0) return -1;
  if (!(height > 0)) return 0;
  const i = Math.floor((offsetY / height) * count);
  return Math.min(count - 1, Math.max(0, i));
}

/** Tick length on the collapsed rail: top-level headings long, deeper ones short, the current one longest. */
export function tickWidth(depth: number, active: boolean): number {
  if (active) return 20;
  return depth === 0 ? 14 : 8;
}

/** The heading the reader is in: the last one whose top is at or above the scroll position. */
export function activeHeading(headings: readonly Heading[], scrollY: number): string | null {
  const offset = 80; // a heading just below the top edge already counts as current
  let active: string | null = null;
  for (const h of headings) {
    if (h.top <= scrollY + offset) active = h.id;
    else break;
  }
  return active ?? headings[0]?.id ?? null;
}
