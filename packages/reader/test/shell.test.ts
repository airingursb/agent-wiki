// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DISPLAY,
  TOC_CLOSE_DELAY_MS,
  TOC_OPEN_DELAY_MS,
  TOC_PINNED_KEY,
} from "../src/display.js";
import type { ShellInput } from "../src/input.js";
import { App, SANDBOX } from "../src/shell/App.js";

const SRC = join(import.meta.dirname, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe("security rules in the source", () => {
  it("never injects HTML", () => {
    for (const f of sources(SRC).filter((f) => /\.(ts|tsx)$/.test(f))) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(
        /dangerouslySetInnerHTML|\.innerHTML|outerHTML|insertAdjacentHTML|document\.write/,
      );
    }
  });

  it("never gives the iframe allow-same-origin", () => {
    expect(SANDBOX).not.toContain("allow-same-origin");
    expect(SANDBOX.split(" ").sort()).toEqual(
      [
        "allow-downloads",
        "allow-forms",
        "allow-modals",
        "allow-popups",
        "allow-popups-to-escape-sandbox",
        "allow-scripts",
      ].sort(),
    );
  });
});

const input: ShellInput = {
  page: {
    id: "pg_7f3k2m9qx0ab",
    title: '<img src=x onerror="alert(1)">',
    address: "awiki://alice/q4",
    visibility: "internal",
  },
  version: {
    id: "v_bbbbbbbbbbbb",
    number: 4,
    created_at: 1_766_000_000_000,
    author: { handle: "alice", display_name: "<b>Alice</b>" },
  },
  content_url: "https://content.example.net/c/pass/index.html",
  display: DEFAULT_DISPLAY,
};

// happy-dom never loads iframes; it logs a harmless NotSupportedError per mount.
const roots: HTMLElement[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    render(null, root);
    root.remove();
  }
});
const mount = (i: ShellInput) => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  roots.push(root);
  act(() => render(h(App, { input: i }), root));
  return root;
};

describe("App", () => {
  it("renders user-written strings as text and frames the content URL in the sandbox", () => {
    const el = mount(input);
    expect(el.querySelector(".awiki-title")?.textContent).toBe(input.page.title);
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelector(".awiki-author")?.textContent).toBe("<b>Alice</b>");
    expect(el.querySelector("b")).toBeNull();
    expect(el.querySelector(".awiki-version")?.textContent).toBe("v4");
    const frame = el.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe(SANDBOX);
    expect(frame?.getAttribute("src")).toBe(input.content_url);
  });

  it("hides the top bar with header=none and the meta line with meta=off", () => {
    expect(
      mount({ ...input, display: { ...DEFAULT_DISPLAY, header: "none" } }).querySelector(
        ".awiki-topbar",
      ),
    ).toBeNull();
    expect(
      mount({ ...input, display: { ...DEFAULT_DISPLAY, meta: "off" } }).querySelector(
        ".awiki-meta",
      ),
    ).toBeNull();
  });

  it("asks the bridge for a fresh report when the iframe loads", () => {
    const el = mount(input);
    const sent: unknown[][] = [];
    const iframe = el.querySelector("iframe") as HTMLIFrameElement;
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: (...args: unknown[]) => sent.push(args) },
    });
    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(sent).toEqual([[{ awiki: 1, type: "report" }, "*"]]);
  });

  it("builds the TOC only from messages sent by its own iframe", () => {
    const el = mount(input);
    // happy-dom doesn't load iframes; stand in a window object for the frame.
    const frameWin = { postMessage() {} };
    Object.defineProperty(el.querySelector("iframe"), "contentWindow", { value: frameWin });
    const send = (data: unknown, source: unknown) => {
      const ev = new Event("message");
      Object.assign(ev, { data, source });
      window.dispatchEvent(ev);
    };
    const headings = {
      awiki: 1,
      type: "headings",
      items: ["One", "Two", "<script>x</script>"].map((text, i) => ({
        id: `h${i}`,
        text,
        level: 2,
        top: i * 100,
      })),
    };
    act(() => {
      send(headings, window);
    });
    expect(el.querySelector(".awiki-toc")).toBeNull();
    act(() => {
      send(headings, frameWin);
    });
    const items = [...el.querySelectorAll(".awiki-toc-panel ol button")].map((b) => b.textContent);
    expect(items).toEqual(["One", "Two", "<script>x</script>"]);
    expect(el.querySelector(".awiki-toc script")).toBeNull();
  });
});

describe("TOC rail", () => {
  afterEach(() => {
    localStorage.clear();
    vi.useRealTimers();
  });

  function withHeadings(texts: string[], levels?: number[]) {
    const el = mount(input);
    const sent: unknown[] = [];
    const frameWin = { postMessage: (m: unknown) => sent.push(m) };
    Object.defineProperty(el.querySelector("iframe"), "contentWindow", { value: frameWin });
    const ev = new Event("message");
    Object.assign(ev, {
      source: frameWin,
      data: {
        awiki: 1,
        type: "headings",
        items: texts.map((text, i) => ({
          id: `h${i}`,
          text,
          level: levels?.[i] ?? 2,
          top: i * 100,
        })),
      },
    });
    act(() => {
      window.dispatchEvent(ev);
    });
    return { el, sent };
  }

  it("starts collapsed: one tick per heading, the first one current and longest", () => {
    const { el } = withHeadings(["A", "B", "C"], [2, 3, 2]);
    const nav = el.querySelector("nav.awiki-toc");
    expect(nav?.getAttribute("aria-label")).toBe("Contents");
    expect(nav?.classList.contains("toc-collapsed")).toBe(true);
    expect(el.querySelector(".awiki-toc-panel")?.hasAttribute("hidden")).toBe(true);
    const ticks = [...el.querySelectorAll<HTMLElement>(".awiki-toc-tick")].map(
      (t) => t.style.width,
    );
    expect(ticks).toEqual(["20px", "8px", "14px"]);
    expect(el.querySelector(".awiki-shell")?.classList.contains("toc-pinned")).toBe(false);
  });

  it("opens on hover after a short delay and closes after leaving", () => {
    vi.useFakeTimers();
    const { el } = withHeadings(["A", "B", "C"]);
    const nav = el.querySelector("nav.awiki-toc") as HTMLElement;
    act(() => {
      nav.dispatchEvent(new MouseEvent("mouseenter"));
      vi.advanceTimersByTime(TOC_OPEN_DELAY_MS);
    });
    expect(nav.classList.contains("toc-open")).toBe(true);
    expect(el.querySelector(".awiki-toc-panel")?.hasAttribute("hidden")).toBe(false);
    act(() => {
      nav.dispatchEvent(new MouseEvent("mouseleave"));
      vi.advanceTimersByTime(TOC_CLOSE_DELAY_MS - 1);
    });
    expect(nav.classList.contains("toc-open")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(nav.classList.contains("toc-collapsed")).toBe(true);
  });

  it("scrolls the page to a heading, and by the wheel delta over the rail", () => {
    const { el, sent } = withHeadings(["A", "B", "C"]);
    act(() => {
      (el.querySelectorAll(".awiki-toc-panel ol button")[2] as HTMLElement).click();
    });
    expect(sent).toContainEqual({ awiki: 1, type: "scroll-to", id: "h2" });
    const wheel = new WheelEvent("wheel", { deltaY: 120, cancelable: true });
    act(() => {
      el.querySelector(".awiki-toc-ticks")?.dispatchEvent(wheel);
    });
    expect(sent).toContainEqual({ awiki: 1, type: "scroll-by", dy: 120 });
    expect(wheel.defaultPrevented).toBe(true);
  });

  it("pins into a column, remembers it, and unpins back to the rail", () => {
    const { el } = withHeadings(["A", "B", "C"]);
    act(() => {
      (el.querySelector(".awiki-toc-toggle") as HTMLElement).click();
    });
    const pin = el.querySelector(".awiki-toc-pin") as HTMLElement;
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      pin.click();
    });
    expect(localStorage.getItem(TOC_PINNED_KEY)).toBe("1");
    expect(el.querySelector(".awiki-shell")?.classList.contains("toc-pinned")).toBe(true);
    expect(el.querySelector(".awiki-toc-rail")).toBeNull();
    expect(el.querySelector(".awiki-toc-pin")?.getAttribute("aria-pressed")).toBe("true");

    const again = withHeadings(["A", "B", "C"]);
    expect(again.el.querySelector("nav.awiki-toc")?.classList.contains("toc-pinned")).toBe(true);

    act(() => {
      (again.el.querySelector(".awiki-toc-pin") as HTMLElement).click();
    });
    expect(localStorage.getItem(TOC_PINNED_KEY)).toBeNull();
    expect(again.el.querySelector(".awiki-toc-rail")).not.toBeNull();
  });
});
