/**
 * Slide decks inside the page (§14.3): the list of slides, which one is on
 * screen, and showing one at a time. Presenting only sets attributes and one
 * style element, so a deck looks as its author made it and can style
 * `html[data-awiki-present]` itself.
 */
import { LIMITS, type PassedKey, passedKey, type Slide } from "../protocol.js";

const PRESENT = "data-awiki-present";
const CURRENT = "data-awiki-current";

/** The deck's slides: `section.slide` that isn't inside another one. Fewer than two is no deck. */
export function slidesOf(doc: Document): HTMLElement[] {
  const all = [...doc.querySelectorAll<HTMLElement>("section.slide")].filter(
    (s) => !s.parentElement?.closest("section.slide"),
  );
  return all.length >= 2 ? all.slice(0, LIMITS.slides) : [];
}

const squeeze = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

function notesOf(slide: Element): string {
  const parts: string[] = [];
  for (const aside of slide.querySelectorAll("aside.notes")) {
    const blocks = aside.querySelectorAll("p, li");
    if (blocks.length === 0) parts.push(squeeze(aside.textContent));
    else for (const b of blocks) if (!b.querySelector("p, li")) parts.push(squeeze(b.textContent));
  }
  return parts.filter(Boolean).join("\n").slice(0, LIMITS.slideNotes);
}

export function describeSlides(slides: Element[]): Slide[] {
  return slides.map((s) => ({
    title: squeeze(s.querySelector("h1, h2, h3, h4, h5, h6")?.textContent).slice(
      0,
      LIMITS.slideTitle,
    ),
    notes: notesOf(s),
  }));
}

interface Size {
  width: number;
  height: number;
}

/** Where a slide goes so that all of it shows, as large as it can be. */
export function fit(slide: Size, screen: Size) {
  const scale = Math.min(screen.width / slide.width, screen.height / slide.height);
  return {
    scale,
    left: (screen.width - slide.width * scale) / 2,
    top: (screen.height - slide.height * scale) / 2,
  };
}

const editable = (t: EventTarget | null) => {
  const el = t as (HTMLElement & { closest?: Element["closest"] }) | null;
  return !!el?.closest?.("input, textarea, select, [contenteditable]");
};

export function startSlides(win: Window, post: (msg: Record<string, unknown>) => void) {
  const doc = win.document;
  let slides: HTMLElement[] = [];
  let sent = "";
  let current = -1;
  /** The slide presented, or null while the page is read. */
  let shown: number | null = null;
  let style: HTMLStyleElement | null = null;

  /** Notes aren't part of the slide people read, unless the author's CSS shows them. */
  const hideNotes = () => {
    if (doc.querySelector("style[data-awiki-notes]") || !doc.head) return;
    const el = doc.createElement("style");
    el.setAttribute("data-awiki-notes", "");
    el.textContent = ":where(section.slide aside.notes){display:none}";
    doc.head.prepend(el);
  };

  const say = (index: number) => {
    if (index === current) return;
    current = index;
    post({ type: "slide", index });
  };

  /** The slide in the middle of the window. */
  const onScreen = () => {
    const middle = win.innerHeight / 2;
    let at = 0;
    slides.forEach((s, i) => {
      if (s.getBoundingClientRect().top <= middle) at = i;
    });
    return at;
  };

  const rules = (css: string) => {
    if (!style) {
      style = doc.createElement("style");
      style.setAttribute("data-awiki", "");
      (doc.head ?? doc.documentElement).appendChild(style);
    }
    style.textContent = css;
  };

  const BASE = `
html[${PRESENT}]{background:#000!important;overflow:hidden!important;scrollbar-width:none}
html[${PRESENT}] body{visibility:hidden!important;overflow:hidden!important}
html[${PRESENT}] [${CURRENT}]{visibility:visible!important;position:fixed!important;margin:0!important;
right:auto!important;bottom:auto!important;max-width:none!important;max-height:none!important;
transform-origin:0 0!important;box-sizing:border-box!important;outline:0!important;z-index:2147483000!important}
html[${PRESENT}] aside.notes{display:none!important}`;

  const place = () => {
    const el = shown === null ? undefined : slides[shown];
    if (!el) return;
    const screen = { width: win.innerWidth, height: win.innerHeight };
    if (!screen.width || !screen.height) return;
    // Measured where the author put it: a slide as wide as the page fills the screen,
    // one with a width of its own keeps its shape.
    el.removeAttribute(CURRENT);
    doc.documentElement.removeAttribute(PRESENT);
    const box = el.getBoundingClientRect();
    const hidden = win.getComputedStyle(el).display === "none";
    const room = doc.documentElement.clientWidth || screen.width;
    const fluid = box.width >= room * 0.9 || box.width === 0;
    doc.documentElement.setAttribute(PRESENT, "");
    el.setAttribute(CURRENT, "");
    const show = hidden ? "display:block!important;" : "";
    const put = (css: string) => rules(`${BASE}\nhtml[${PRESENT}] [${CURRENT}]{${show}${css}}`);
    let size: Size = { width: box.width, height: box.height };
    if (fluid) {
      const full = `left:0!important;top:0!important;width:${screen.width}px!important;min-height:${screen.height}px!important;`;
      put(`${full}height:auto!important;transform:none!important`);
      // More than a screenful is made smaller rather than cut off.
      size = { width: screen.width, height: Math.max(screen.height, el.scrollHeight) };
    }
    const f = fit(size, screen);
    put(
      `left:${f.left}px!important;top:${f.top}px!important;width:${size.width}px!important;` +
        `height:${size.height}px!important;min-height:0!important;transform:scale(${f.scale})!important`,
    );
  };

  const present = (index: number | null) => {
    if (slides.length === 0) return;
    const from = shown;
    for (const s of slides) s.removeAttribute(CURRENT);
    if (index === null) {
      shown = null;
      doc.documentElement.removeAttribute(PRESENT);
      style?.remove();
      style = null;
      if (from !== null) slides[from]?.scrollIntoView({ block: "start" });
      return;
    }
    shown = Math.min(index, slides.length - 1);
    place();
    say(shown);
  };

  const goTo = (index: number) => {
    const i = Math.min(index, slides.length - 1);
    if (shown !== null) present(i);
    else {
      slides[i]?.scrollIntoView({ block: "start" });
      if (slides[i]) say(i);
    }
  };

  // While presenting, the reader's keys drive the show, wherever the focus is.
  win.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (shown === null || e.metaKey || e.ctrlKey || e.altKey || editable(e.target)) return;
      const key: PassedKey | null = passedKey(e.key);
      if (!key) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      post({ type: "key", key });
    },
    true,
  );
  let moved = 0;
  const active = () => {
    const now = Date.now();
    if (shown === null || now - moved < 500) return;
    moved = now;
    post({ type: "activity" });
  };
  for (const type of ["pointermove", "pointerdown"]) win.addEventListener(type, active, true);

  return {
    presenting: () => shown !== null,
    slides: () => slides,
    /** The document changed: look at the slides again. */
    report(again = false) {
      slides = slidesOf(doc);
      if (slides.length === 0) return;
      hideNotes();
      const items = describeSlides(slides);
      const json = JSON.stringify(items);
      if (again || json !== sent) {
        sent = json;
        if (again) current = -1;
        post({ type: "slides", items });
      }
      say(shown ?? onScreen());
    },
    onScroll() {
      if (slides.length > 0 && shown === null) say(onScreen());
    },
    onResize() {
      place();
    },
    handle(d: Record<string, unknown>): boolean {
      if (d.type !== "slide-to" && d.type !== "present") return false;
      const i = d.index;
      const index = typeof i === "number" && Number.isInteger(i) && i >= 0 ? i : null;
      if (d.type === "present") present(index);
      else if (index !== null) goTo(index);
      return true;
    },
  };
}
