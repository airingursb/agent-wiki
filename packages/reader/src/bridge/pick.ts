/**
 * Picking a part of the page to comment on (§11.1): hover outlines what a
 * click would take, a click takes it, dragging on a picture marks an area.
 * While it is on, the page's own buttons and links don't react. The outline is
 * one element of ours on top of the page; the page itself isn't changed.
 */
import type { Anchor, ElementAnchor, ImageAnchor, Rect } from "@awiki/core/anchors";
import { partName } from "../part-name.js";
import { type PickedPart, passedKey } from "../protocol.js";
import { headingBefore } from "./text.js";

const OURS = "data-awiki-pick";
/** A drag shorter than this is a click. */
const DRAG_PX = 6;
/** Corners are at least this easy to hit. */
const GRIP_PX = 14;

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** Whole things people mean when they point at something inside them. */
function whole(el: Element): Element {
  return el.closest("svg") ?? el.closest("td, th")?.closest("tr") ?? el;
}

const usable = (el: Element | null): el is Element =>
  !!el && !["HTML", "BODY", "HEAD"].includes(el.tagName.toUpperCase());

/** What a click on `at` takes: not a word in a sentence but the sentence's block. */
export function partAt(win: Window, at: Element | null): Element | null {
  if (!usable(at)) return null;
  let el = whole(at);
  while (
    el.tagName !== "IMG" &&
    el.parentElement &&
    win.getComputedStyle(el).display.startsWith("inline")
  ) {
    if (["VIDEO", "CANVAS", "BUTTON", "svg", "INPUT", "SELECT"].includes(el.tagName)) break;
    el = el.parentElement;
  }
  return usable(el) ? el : null;
}

/** The next larger part, passing wrappers that look the same. */
export function around(el: Element): Element | null {
  const box = el.getBoundingClientRect();
  for (let p = el.parentElement; usable(p); p = p.parentElement) {
    const b = p.getBoundingClientRect();
    if (Math.abs(b.width - box.width) > 4 || Math.abs(b.height - box.height) > 4) return p;
  }
  return null;
}

const plainId = (id: string) => /^[A-Za-z][\w-]{0,63}$/.test(id);

/** A short selector for `el` that finds it and nothing else first, or null. */
export function selectorFor(doc: Document, el: Element): string | null {
  const parts: string[] = [];
  for (let e: Element | null = el; e && e !== doc.documentElement; e = e.parentElement) {
    const tag = e.tagName.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) return null;
    if (plainId(e.id)) {
      parts.unshift(`${e === el ? tag : ""}#${e.id}`);
    } else {
      const same = [...(e.parentElement?.children ?? [])].filter((c) => c.tagName === e?.tagName);
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(e) + 1})` : tag);
    }
    const css = parts.join(" > ");
    if (css.length > 500) return null;
    if (doc.querySelector(css) === el && doc.querySelectorAll(css).length === 1) return css;
  }
  return null;
}

const clamp = (n: number) => Math.min(1, Math.max(0, n));
/** Four decimals are finer than a pixel and keep anchors short. */
const round = (n: number) => Math.round(clamp(n) * 1e4) / 1e4;

interface Area {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function anchorFor(win: Window, el: Element, area: Rect | null): Anchor | null {
  const doc = win.document;
  const slide = el.closest("section.slide");
  const deck = [...doc.querySelectorAll("section.slide")].filter(
    (s) => !s.parentElement?.closest("section.slide"),
  );
  const index = deck.length >= 2 ? deck.findIndex((s) => s.contains(el)) : -1;
  const inSlide = (a: ElementAnchor | ImageAnchor): Anchor =>
    index >= 0 ? { type: "slide", index, anchor: a } : a;
  if (index >= 0 && el === slide && deck[index] === el) return { type: "slide", index };

  const src = el.tagName === "IMG" ? el.getAttribute("src") : null;
  if (src && src.length <= 2048)
    return inSlide({ type: "image", src, ...(area ? { rect: area } : {}) });

  const css = selectorFor(doc, el);
  if (!css) return null;
  const box = el.getBoundingClientRect();
  const { scrollWidth: w, scrollHeight: h } = doc.documentElement;
  const a: ElementAnchor = { type: "element", css, tag: el.tagName.toLowerCase() };
  const text = clean(el.textContent).slice(0, 120).trim();
  if (text) a.text = text;
  if (w > 0 && h > 0) {
    a.rect = {
      x: round((box.left + win.scrollX) / w),
      y: round((box.top + win.scrollY) / h),
      w: round(box.width / w),
      h: round(box.height / h),
    };
  }
  const heading = headingBefore(doc, el);
  if (heading) a.heading = heading;
  return inSlide(a);
}

export function startPick(win: Window, post: (msg: Record<string, unknown>) => void) {
  const doc = win.document;
  let on = false;
  let hover: Element | null = null;
  let picked: Element | null = null;
  /** What "narrower" goes back to. */
  let inner: Element[] = [];
  /** The marked area of a picked picture, as fractions of it. */
  let area: Area | null = null;
  let drag: { img: Element; from: Area | null; grip: "new" | "nw" | "ne" | "sw" | "se" } | null =
    null;
  let start: { x: number; y: number } | null = null;
  let moved = false;
  let layer: HTMLElement | null = null;
  let frame = 0;

  const isPicture = (el: Element | null): el is Element => el?.tagName === "IMG";
  const rectOf = (a: Area | null): Rect | null => {
    if (!a) return null;
    const x = Math.min(a.x0, a.x1);
    const y = Math.min(a.y0, a.y1);
    const w = Math.abs(a.x1 - a.x0);
    const h = Math.abs(a.y1 - a.y0);
    if (w >= 0.995 && h >= 0.995) return null; // all of it
    return { x: round(x), y: round(y), w: round(w), h: round(h) };
  };

  // ── our layer ──
  const box = (cls: string, b: { left: number; top: number; width: number; height: number }) => {
    const el = doc.createElement("div");
    const picture = cls === "area";
    el.style.cssText =
      `position:fixed;box-sizing:border-box;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;` +
      (cls === "hover"
        ? "border:2px dashed rgba(255,140,0,.8);border-radius:3px"
        : `border:2px solid rgb(255,140,0);border-radius:${picture ? 0 : 3}px${picture ? ";background:rgba(255,200,0,.18)" : ""}`);
    return el;
  };
  const draw = () => {
    frame = 0;
    layer?.replaceChildren();
    if (!on || !layer) return;
    if (hover && hover !== picked && !drag) {
      const b = hover.getBoundingClientRect();
      layer.append(
        box("hover", {
          left: b.left - 3,
          top: b.top - 3,
          width: b.width + 6,
          height: b.height + 6,
        }),
      );
    }
    if (!picked) return;
    const b = picked.getBoundingClientRect();
    const r = isPicture(picked) ? (rectOf(area) ?? { x: 0, y: 0, w: 1, h: 1 }) : null;
    if (r) {
      const left = b.left + r.x * b.width;
      const top = b.top + r.y * b.height;
      const mark = box("area", { left, top, width: r.w * b.width, height: r.h * b.height });
      layer.append(mark);
      for (const [x, y] of [
        [left, top],
        [left + r.w * b.width, top],
        [left, top + r.h * b.height],
        [left + r.w * b.width, top + r.h * b.height],
      ] as const) {
        const g = doc.createElement("div");
        g.style.cssText = `position:fixed;left:${x - 5}px;top:${y - 5}px;width:10px;height:10px;box-sizing:border-box;border-radius:50%;background:#fff;border:2px solid rgb(255,140,0)`;
        layer.append(g);
      }
    } else {
      layer.append(
        box("picked", {
          left: b.left - 3,
          top: b.top - 3,
          width: b.width + 6,
          height: b.height + 6,
        }),
      );
    }
    const tag = doc.createElement("div");
    tag.textContent = r && rectOf(area) ? "Marked area" : partName(picked.tagName.toLowerCase());
    const below = b.bottom + 34 < win.innerHeight;
    tag.style.cssText =
      `position:fixed;left:${Math.max(4, b.left)}px;top:${below ? b.bottom + 8 : Math.max(4, b.top - 34)}px;` +
      "padding:4px 10px;border-radius:8px;background:#1d1d1f;color:#fff;font:600 12px/1.4 system-ui,sans-serif;white-space:nowrap";
    layer.append(tag);
  };
  const redraw = () => {
    if (!frame) frame = win.requestAnimationFrame(draw);
  };

  // ── what is picked ──
  const tell = () => {
    const anchor = picked ? anchorFor(win, picked, rectOf(area)) : null;
    const part: PickedPart | null =
      picked && anchor
        ? { anchor, wider: around(picked) !== null, narrower: inner.length > 0 }
        : null;
    post({ type: "picked", part });
  };
  const take = (el: Element | null, a: Area | null = null) => {
    picked = el;
    area = a;
    inner = [];
    redraw();
    tell();
  };

  const under = (e: MouseEvent) => doc.elementFromPoint(e.clientX, e.clientY);
  const within = (img: Element, e: MouseEvent) => {
    const b = img.getBoundingClientRect();
    return {
      x: clamp((e.clientX - b.left) / (b.width || 1)),
      y: clamp((e.clientY - b.top) / (b.height || 1)),
    };
  };
  /** The corner of the marked area under the pointer. */
  const gripAt = (e: MouseEvent) => {
    if (!isPicture(picked)) return null;
    const b = picked.getBoundingClientRect();
    const r = rectOf(area) ?? { x: 0, y: 0, w: 1, h: 1 };
    const near = (x: number, y: number) =>
      Math.abs(b.left + x * b.width - e.clientX) <= GRIP_PX &&
      Math.abs(b.top + y * b.height - e.clientY) <= GRIP_PX;
    if (near(r.x, r.y)) return "nw";
    if (near(r.x + r.w, r.y)) return "ne";
    if (near(r.x, r.y + r.h)) return "sw";
    if (near(r.x + r.w, r.y + r.h)) return "se";
    return null;
  };

  const stop = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    e.stopImmediatePropagation();
  };

  const onDown = (e: PointerEvent) => {
    stop(e);
    if (e.button > 0) return;
    start = { x: e.clientX, y: e.clientY };
    moved = false;
    const grip = gripAt(e);
    const at = under(e);
    if (grip && picked) {
      const r = rectOf(area) ?? { x: 0, y: 0, w: 1, h: 1 };
      drag = { img: picked, grip, from: { x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h } };
    } else if (isPicture(at) && e.pointerType !== "touch") {
      // A finger on a picture scrolls the page; it marks an area by its corners.
      drag = { img: at, grip: "new", from: null };
    }
  };
  const onMove = (e: PointerEvent) => {
    stop(e);
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > DRAG_PX) moved = true;
    if (drag && moved && start) {
      const p = within(drag.img, e);
      picked = drag.img;
      inner = [];
      if (drag.from) {
        const { x0, y0, x1, y1 } = drag.from;
        const west = drag.grip.endsWith("w");
        const north = drag.grip.startsWith("n");
        area = {
          x0: west ? p.x : x0,
          y0: north ? p.y : y0,
          x1: west ? x1 : p.x,
          y1: north ? y1 : p.y,
        };
      } else {
        const b = drag.img.getBoundingClientRect();
        area = {
          x0: clamp((start.x - b.left) / (b.width || 1)),
          y0: clamp((start.y - b.top) / (b.height || 1)),
          x1: p.x,
          y1: p.y,
        };
      }
      redraw();
      return;
    }
    if (e.pointerType !== "touch") {
      const el = partAt(win, under(e));
      if (el !== hover) {
        hover = el;
        redraw();
      }
    }
  };
  const onUp = (e: PointerEvent) => {
    stop(e);
    const dragged = drag !== null && moved;
    drag = null;
    start = null;
    if (dragged) {
      const r = rectOf(area);
      // A line or a dot marks nothing.
      if (r && (r.w < 0.01 || r.h < 0.01)) area = null;
      redraw();
      tell();
    }
  };
  const onClick = (e: MouseEvent) => {
    stop(e);
    if (moved) {
      moved = false;
      return;
    }
    const el = partAt(win, under(e));
    // Pressing a corner without moving it keeps the area.
    if (el && el === picked && isPicture(el) && area && gripAt(e)) return;
    if (el) take(el);
  };
  const onKey = (e: KeyboardEvent) => {
    if (passedKey(e.key) !== "Escape") return;
    stop(e);
    post({ type: "key", key: "Escape" });
  };
  const onTouch = (e: TouchEvent) => {
    // Dragging a corner must not scroll the page.
    if (drag) stop(e);
    else e.stopImmediatePropagation();
  };
  const cancel = () => {
    drag = null;
    start = null;
  };

  const listeners: [string, (e: never) => void][] = [
    ["pointerdown", onDown],
    ["pointermove", onMove],
    ["pointerup", onUp],
    ["pointercancel", cancel],
    ["click", onClick],
    ["keydown", onKey],
    ["touchstart", onTouch],
    ["touchmove", onTouch],
    ["scroll", redraw],
    ["resize", redraw],
    ...[
      "mousedown",
      "mouseup",
      "dblclick",
      "contextmenu",
      "dragstart",
      "submit",
      "selectstart",
    ].map((t): [string, (e: never) => void] => [t, stop]),
  ];

  const set = (next: boolean) => {
    if (next === on) return;
    on = next;
    for (const [type, fn] of listeners) {
      const f = fn as EventListener;
      if (on) win.addEventListener(type, f, { capture: true, passive: false });
      else win.removeEventListener(type, f, { capture: true });
    }
    hover = null;
    picked = null;
    area = null;
    inner = [];
    drag = null;
    if (on) {
      layer = doc.createElement("div");
      layer.setAttribute(OURS, "");
      layer.style.cssText =
        "position:fixed;inset:0;pointer-events:none;z-index:2147483600;margin:0;padding:0;border:0;background:none";
      doc.documentElement.append(layer);
      doc.documentElement.style.setProperty("cursor", "crosshair");
    } else {
      layer?.remove();
      layer = null;
      doc.documentElement.style.removeProperty("cursor");
    }
  };

  return {
    on: () => on,
    handle(d: Record<string, unknown>): boolean {
      if (d.type === "pick") {
        set(d.on === true);
        return true;
      }
      if (d.type !== "pick-step") return false;
      if (!on || !picked) return true;
      if (d.to === "wider") {
        const next = around(picked);
        if (next) {
          inner.push(picked);
          picked = next;
          area = null;
        }
      } else {
        picked = inner.pop() ?? picked;
        area = null;
      }
      picked.scrollIntoView?.({ block: "nearest" });
      redraw();
      tell();
      return true;
    },
  };
}
