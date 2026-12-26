/**
 * Comments inside the page (§11.2–11.3, D32): reports the reader's text
 * selection as an anchor, finds the shell's threads in this version,
 * highlights the open ones and reports clicks on them. Like the rest of the
 * bridge it has no authority: the shell decides what to do with any of it.
 *
 * Text highlights use the CSS Custom Highlight API, so the author's DOM is not
 * changed; browsers without it still get positions, just no colour. Element
 * anchors get a data attribute for an outline.
 */
import type { ElementAnchor, ImageAnchor } from "@awiki/core/anchors";
import { searchBudget, TextFinder } from "@awiki/core/find-text";
import { type HighlightItem, parseHighlightItems } from "../protocol.js";
import { buildIndex, rangeAt, type TextIndex, textAnchor } from "./text.js";

const MARK = "data-awiki-comment";
const ACTIVE = "data-awiki-comment-active";
const STYLE = `::highlight(awiki-comment){background-color:rgba(255,200,0,.32)}
::highlight(awiki-comment-active){background-color:rgba(255,160,0,.62)}
[${MARK}]{outline:2px solid rgba(255,180,0,.75);outline-offset:2px}
[${ACTIVE}]{outline-color:rgb(255,140,0)}`;

interface Found {
  id: string;
  resolved: boolean;
  /** The slide it is on (§14.3). */
  slide?: number;
  /** On a slide as a whole: outlined only while it is the active thread. */
  whole?: boolean;
  range?: Range;
  start?: number;
  end?: number;
  el?: Element | undefined;
}

type HighlightsLike = { set(name: string, h: unknown): void; delete(name: string): void };
type HighlightCtor = new (...ranges: Range[]) => unknown;

function locateElement(doc: Document, a: ElementAnchor): Element | null {
  const fits = (el: Element | null) =>
    !!el &&
    el.tagName.toLowerCase() === a.tag &&
    (!a.text || (el.textContent ?? "").replace(/\s+/g, " ").trim().startsWith(a.text.trim()));
  let el: Element | null = null;
  try {
    el = doc.querySelector(a.css);
  } catch {
    el = null; // not a selector this browser understands
  }
  if (fits(el)) return el;
  if (!a.text) return null;
  for (const c of doc.getElementsByTagName(a.tag)) if (fits(c)) return c;
  return null;
}

function locateImage(doc: Document, a: ImageAnchor): Element | null {
  for (const img of doc.images) {
    if (img.getAttribute("src") === a.src || img.currentSrc.endsWith(a.src)) return img;
  }
  return null;
}

export function startComments(
  win: Window,
  post: (msg: Record<string, unknown>) => void,
  o: {
    /** Nothing is highlighted while the page is presented or a part is being picked. */
    quiet?: () => boolean;
    slides?: () => Element[];
  } = {},
) {
  const doc = win.document;
  const css = (win as unknown as { CSS?: { highlights?: HighlightsLike } }).CSS;
  const Highlight = (win as unknown as { Highlight?: HighlightCtor }).Highlight;
  let items: HighlightItem[] = [];
  let found: Found[] = [];
  let active: string | null = null;
  let index: TextIndex | null = null;
  let styled = false;

  const style = () => {
    if (styled || !doc.head) return;
    styled = true;
    const el = doc.createElement("style");
    el.setAttribute("data-awiki", "");
    el.textContent = STYLE;
    doc.head.appendChild(el);
  };

  const paint = () => {
    for (const el of doc.querySelectorAll(`[${MARK}]`)) {
      el.removeAttribute(MARK);
      el.removeAttribute(ACTIVE);
    }
    const open = o.quiet?.() ? [] : found.filter((f) => !f.resolved || f.id === active);
    for (const f of open) {
      if (!f.el || (f.whole && f.id !== active)) continue;
      f.el.setAttribute(MARK, f.id);
      if (f.id === active) f.el.setAttribute(ACTIVE, "");
    }
    if (!css?.highlights || !Highlight) return;
    const ranges = (pick: (f: Found) => boolean) =>
      open.filter((f) => f.range && pick(f)).map((f) => f.range as Range);
    css.highlights.set("awiki-comment", new Highlight(...ranges((f) => f.id !== active)));
    css.highlights.set("awiki-comment-active", new Highlight(...ranges((f) => f.id === active)));
  };

  /** Finds every thread again and tells the shell where they are. */
  const locate = () => {
    index = buildIndex(doc);
    const idx = index;
    const finder = new TextFinder(idx.text);
    const budget = searchBudget();
    found = [];
    const missing: string[] = [];
    const slides = o.slides?.() ?? [];
    for (const item of items) {
      const a = item.anchor.type === "slide" ? item.anchor.anchor : item.anchor;
      const f: Found = { id: item.id, resolved: item.resolved };
      if (a?.type === "text") {
        const at = finder.find(a, budget);
        const range = at ? rangeAt(doc, idx, at.start, at.end) : null;
        if (at && range) Object.assign(f, { range, start: at.start, end: at.end });
      } else if (a?.type === "element") {
        f.el = locateElement(doc, a) ?? undefined;
      } else if (a?.type === "image") {
        f.el = locateImage(doc, a) ?? undefined;
      }
      if (item.anchor.type === "slide" && !a) {
        f.el = slides[item.anchor.index];
        f.whole = true;
      }
      const at = f.range?.startContainer ?? f.el;
      const slide = at ? slides.findIndex((s) => s.contains(at)) : -1;
      if (slide >= 0) f.slide = slide;
      if (f.range || f.el) found.push(f);
      else missing.push(item.id);
    }
    style();
    paint();
    const top = (f: Found) => {
      const r = (f.range ?? f.el)?.getBoundingClientRect();
      return Math.max(0, Math.round((r?.top ?? 0) + win.scrollY));
    };
    post({
      type: "anchors",
      found: found.map((f) => ({
        id: f.id,
        top: top(f),
        ...(f.slide === undefined ? {} : { slide: f.slide }),
      })),
      missing,
    });
  };

  // ── the reader's selection ──
  let sent = false;
  const report = () => {
    const sel = win.getSelection();
    const range = sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    const anchor =
      range && doc.body?.contains(range.commonAncestorContainer)
        ? textAnchor(doc, buildIndex(doc), range)
        : null;
    if (!range || !anchor) {
      if (sent) post({ type: "selection", anchor: null, rect: null });
      sent = false;
      return;
    }
    const r = range.getBoundingClientRect();
    post({ type: "selection", anchor, rect: { x: r.left, y: r.top, w: r.width, h: r.height } });
    sent = true;
  };
  let timer = 0;
  const later = () => {
    win.clearTimeout(timer);
    timer = win.setTimeout(report, 120);
  };
  doc.addEventListener("mouseup", later);
  doc.addEventListener("keyup", later);
  doc.addEventListener("selectionchange", () => {
    // Only clearing is urgent; a growing selection is reported on mouseup/keyup.
    if (sent && win.getSelection()?.isCollapsed) later();
  });

  // ── clicks on highlights ──
  doc.addEventListener("click", (e: MouseEvent) => {
    if (o.quiet?.() || win.getSelection()?.isCollapsed === false) return;
    const t = e.target as { closest?: (s: string) => Element | null } | null;
    const target = typeof t?.closest === "function" ? t.closest(`[${MARK}]`) : null;
    let id = target?.getAttribute(MARK) ?? null;
    if (!id && index) {
      const d = doc as Document & {
        caretPositionFromPoint?: (
          x: number,
          y: number,
        ) => { offsetNode: Node; offset: number } | null;
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      const p = d.caretPositionFromPoint?.(e.clientX, e.clientY);
      const r = p ? null : d.caretRangeFromPoint?.(e.clientX, e.clientY);
      const node = p?.offsetNode ?? r?.startContainer;
      const off = p?.offset ?? r?.startOffset ?? 0;
      const i = node ? index.nodes.indexOf(node as Text) : -1;
      if (i >= 0) {
        const at = (index.starts[i] as number) + off;
        const hit = found.find(
          (f) =>
            f.start !== undefined &&
            f.end !== undefined &&
            at >= f.start &&
            at <= f.end &&
            (!f.resolved || f.id === active),
        );
        id = hit?.id ?? null;
      }
    }
    if (id) post({ type: "thread-click", id });
  });

  // ── scrolling to a thread ──
  /**
   * The thread the shell asked for, until the reader moves the page. A scroll
   * made while the page is still loading can be lost or left behind by what
   * loads above it, so it is checked again as the page settles. The thread's
   * place may not even be parsed yet: then it is scrolled to once it is found.
   */
  let aim: string | null = null;
  const letGo = () => {
    aim = null;
  };
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
    win.addEventListener(type, letGo, { passive: true, capture: true });
  const boxOf = (id: string | null) => {
    const f = found.find((x) => x.id === id);
    return (f?.range ?? f?.el)?.getBoundingClientRect();
  };
  const scrollToThread = (box: DOMRect) =>
    win.scrollTo({ top: Math.max(0, box.top + win.scrollY - win.innerHeight / 3) });
  /** Scrolls to the thread again if it isn't on screen any more. */
  const keepAim = () => {
    const box = aim === null ? undefined : boxOf(aim);
    if (box && (box.bottom <= 0 || box.top >= win.innerHeight)) scrollToThread(box);
  };
  /** Checks again shortly after a scroll, then stops minding it once the page has loaded. */
  const settle = (delays: number[]) => {
    const [next, ...rest] = delays;
    if (next === undefined) {
      if (doc.readyState === "complete") letGo();
      return;
    }
    win.setTimeout(() => {
      keepAim();
      if (aim !== null) settle(rest);
    }, next);
  };
  const goToAim = () => {
    let box = boxOf(aim);
    if (!box && doc.readyState === "complete" && items.some((i) => i.id === aim)) {
      // Looked for before the end of the page was there, and nothing will ask again.
      locate();
      box = boxOf(aim);
    }
    if (box) {
      scrollToThread(box);
      settle([50, 300, 700]);
    } else if (doc.readyState === "complete") letGo();
  };
  if (doc.readyState !== "complete")
    win.addEventListener("load", () => settle([0, 300, 700]), { once: true });

  let relocate = 0;
  return {
    repaint: paint,
    /** After layout changes: positions move, so report them again. */
    onResize() {
      if (!items.length) return;
      win.clearTimeout(relocate);
      relocate = win.setTimeout(() => {
        locate();
        keepAim();
      }, 200);
    },
    /** Handles a shell message; returns false for messages that aren't about comments. */
    handle(d: Record<string, unknown>): boolean {
      if (d.type === "highlight") {
        const next = parseHighlightItems(d.items);
        if (next) {
          const waiting = aim !== null && !boxOf(aim);
          items = next;
          locate();
          if (waiting) goToAim();
        }
        return true;
      }
      if (d.type === "focus") {
        active = typeof d.id === "string" ? d.id : null;
        paint();
        // A presented deck shows a slide, not a place on the page; the shell moves it.
        if (o.quiet?.()) return true;
        aim = active;
        goToAim();
        return true;
      }
      if (d.type === "clear-selection") {
        win.getSelection()?.removeAllRanges();
        sent = false;
        return true;
      }
      return false;
    },
  };
}
