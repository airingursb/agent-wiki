/**
 * Whether the page got to show something (§14.4). A web app that fails while
 * it starts leaves an empty page; the shell then says what went wrong. Only
 * reported until something is on screen: later errors are the app's business.
 */
import { LIMITS } from "../protocol.js";

/** Does the body show anything: text, or something drawn? */
export function showsSomething(doc: Document): boolean {
  const body = doc.body;
  if (!body) return false;
  // biome-ignore lint/performance/useDomNodeTextContent: textContent has the scripts in it too
  if ((body.innerText ?? body.textContent ?? "").trim() !== "") return true;
  return [...body.querySelectorAll("img, svg, canvas, video, iframe, input, button")].some((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  });
}

const line = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, LIMITS.line);
/** `assets/map.js`, without the pass in front of it. */
const file = (url: string) => {
  try {
    return new URL(url).pathname.replace(/^\/c\/[^/]+\//, "");
  } catch {
    return url;
  }
};

export function watchHealth(win: Window, post: (msg: Record<string, unknown>) => void): void {
  const doc = win.document;
  let done = false;
  let failure: { what: "error" | "file"; text: string } | null = null;
  const fail = (what: "error" | "file", text: string) => {
    if (done || failure) return;
    failure = { what, text: line(text) };
    // The error may still leave a page behind, or a later script may draw it.
    win.setTimeout(check, 1500);
  };
  const shown = () => {
    if (done) return;
    done = true;
    observer?.disconnect();
    post({ type: "shown" });
  };
  const check = () => {
    if (done) return;
    if (showsSomething(doc)) shown();
    else if (failure) post({ type: "broken", ...failure });
  };
  win.addEventListener(
    "error",
    (e: Event) => {
      const el = e.target as (HTMLScriptElement & HTMLLinkElement) | null;
      if (el && el.nodeType === 1) {
        if (el.tagName === "SCRIPT") fail("file", file(el.src));
        else if (el.tagName === "LINK" && el.rel === "stylesheet") fail("file", file(el.href));
        return;
      }
      const err = e as ErrorEvent;
      const where = err.filename ? `${file(err.filename)}: ` : "";
      // What a browser says of a script from elsewhere, which here is any that isn't a module.
      const muted = !err.message || /^script error\.?$/i.test(err.message);
      fail(
        "error",
        muted
          ? "A script stopped with an error. The browser's console says which."
          : `${where}${err.message}`,
      );
    },
    true,
  );
  win.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    fail("error", String((e.reason as Error | undefined)?.message ?? e.reason));
  });
  const observer =
    typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver(() => {
          if (showsSomething(doc)) shown();
        });
  const start = () => {
    check();
    if (!done && doc.body)
      observer?.observe(doc.body, { childList: true, subtree: true, characterData: true });
  };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
  win.addEventListener("load", check, { once: true });
}
