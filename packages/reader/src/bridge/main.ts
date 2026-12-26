/**
 * The bridge script (design §8.4). The content origin injects it at the start
 * of `<head>` of every HTML page body:
 *
 *   <script src="…/bridge.js" data-parent-origin="https://wiki.example.com"></script>
 *
 * It runs inside the sandboxed iframe, next to author scripts, and only
 * reports facts about the page to the shell: headings, height, scroll, the
 * reader's text selection and where comment anchors are (D32). The
 * shell treats everything it sends as untrusted (author code can post the
 * same messages), so the bridge holds no secrets and has no authority.
 *
 * Target origin: messages go to `data-parent-origin` when the content origin
 * sets it (it knows the app origin from config). The fallback `*` is safe
 * because the messages carry only data the page itself already has.
 */
import { isScrollDelta, PROTOCOL_VERSION } from "../protocol.js";
import { startComments } from "./comments.js";
import { collectHeadings, findHeading } from "./headings.js";
import { watchHealth } from "./health.js";
import { startPick } from "./pick.js";
import { slidesOf, startSlides } from "./slides.js";

export function startBridge(win: Window, parentOrigin: string): void {
  const doc = win.document;
  const parent = win.parent;
  if (!parent || parent === win) return; // not framed: nothing to talk to

  const post = (msg: Record<string, unknown>) => {
    parent.postMessage({ awiki: PROTOCOL_VERSION, ...msg }, parentOrigin);
  };

  watchHealth(win, post);
  const pick = startPick(win, post);
  const slides = startSlides(win, post);
  const comments = startComments(win, post, {
    quiet: () => slides.presenting() || pick.on(),
    slides: () => slidesOf(doc),
  });
  let lastHeadings = "";
  let lastHeight = -1;
  const report = () => {
    const items = collectHeadings(doc);
    const json = JSON.stringify(items);
    if (json !== lastHeadings) {
      lastHeadings = json;
      post({ type: "headings", items });
    }
    const height = Math.ceil(doc.documentElement.scrollHeight);
    if (height !== lastHeight) {
      lastHeight = height;
      post({ type: "height", px: height });
      comments.onResize();
    }
    slides.report();
  };

  let frame = 0;
  const schedule = (fn: () => void) => {
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      fn();
    });
  };

  win.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== parent) return;
    const d = event.data as Record<string, unknown> | null;
    if (!d || d.awiki !== PROTOCOL_VERSION) return;
    if (d.type === "scroll-to" && typeof d.id === "string") {
      findHeading(doc, d.id)?.scrollIntoView({ block: "start" });
    } else if (d.type === "scroll-by" && isScrollDelta(d.dy)) {
      win.scrollBy(0, d.dy);
    } else if (d.type === "report") {
      // The shell may have started listening after our first report.
      lastHeadings = "";
      lastHeight = -1;
      slides.report(true);
      report();
    } else if (d.type === "print") {
      win.print();
    } else if (slides.handle(d)) {
      if (d.type === "present") comments.repaint();
    } else if (pick.handle(d)) {
      comments.repaint();
    } else {
      comments.handle(d);
    }
  });
  win.addEventListener(
    "scroll",
    () =>
      schedule(() => {
        post({ type: "scroll", y: win.scrollY });
        slides.onScroll();
      }),
    { passive: true },
  );
  win.addEventListener("resize", () =>
    schedule(() => {
      slides.onResize();
      report();
    }),
  );
  const start = () => {
    post({ type: "ready" });
    report();
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => schedule(report)).observe(doc.documentElement);
    }
  };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
  win.addEventListener("load", report, { once: true });
}

const script = typeof document !== "undefined" ? document.currentScript : null;
if (script) startBridge(window, script.getAttribute("data-parent-origin") || "*");
