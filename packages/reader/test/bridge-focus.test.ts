// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startComments } from "../src/bridge/comments.js";

const T1 = "cm_111111111111";

/** A page whose paragraph sits 2000 px down; `scrolled` is where the page really is. */
function page(lose: number) {
  document.body.innerHTML = '<p id="target">p99 is 82 ms</p>';
  const el = document.querySelector("p") as HTMLElement;
  const s = { y: 0, calls: 0 };
  el.getBoundingClientRect = () => ({ top: 2000 - s.y, bottom: 2020 - s.y }) as unknown as DOMRect;
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => s.y);
  vi.spyOn(window, "scrollTo").mockImplementation(((o: { top: number }) => {
    s.calls++;
    if (s.calls > lose) s.y = o.top; // the first ones are lost
  }) as never);
  const c = startComments(window as unknown as Window, () => {});
  const anchor = { type: "element", css: "#target", tag: "p", text: "p99 is 82 ms" };
  c.handle({ type: "highlight", items: [{ id: T1, anchor, resolved: false }] });
  return { s, c };
}

describe("scrolling to a thread", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("scrolls once when the page takes it", () => {
    const { s, c } = page(0);
    c.handle({ type: "focus", id: T1 });
    vi.advanceTimersByTime(5000);
    expect(s).toEqual({ y: 2000 - window.innerHeight / 3, calls: 1 });
  });

  it("tries again when the scroll was lost", () => {
    const { s, c } = page(2);
    c.handle({ type: "focus", id: T1 });
    expect(s.y).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(s).toEqual({ y: 2000 - window.innerHeight / 3, calls: 3 });
  });

  it("waits for a place that isn't parsed yet", () => {
    const state = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const { s, c } = page(0);
    const el = document.querySelector("p") as HTMLElement;
    const anchor = { type: "element", css: "#target", tag: "p", text: "p99 is 82 ms" };
    const highlight = { type: "highlight", items: [{ id: T1, anchor, resolved: false }] };
    el.remove();
    c.handle(highlight);
    c.handle({ type: "focus", id: T1 });
    expect(s.calls).toBe(0);
    document.body.append(el);
    state.mockReturnValue("interactive");
    c.handle(highlight);
    expect(s).toEqual({ y: 2000 - window.innerHeight / 3, calls: 1 });
  });

  it("looks again when the page finished loading before it was asked", () => {
    const state = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const { s, c } = page(0);
    const el = document.querySelector("p") as HTMLElement;
    const anchor = { type: "element", css: "#target", tag: "p", text: "p99 is 82 ms" };
    el.remove();
    c.handle({ type: "highlight", items: [{ id: T1, anchor, resolved: false }] });
    document.body.append(el);
    state.mockReturnValue("complete");
    c.handle({ type: "focus", id: T1 });
    expect(s).toEqual({ y: 2000 - window.innerHeight / 3, calls: 1 });
  });

  it("leaves the page alone once the reader moves it", () => {
    const { s, c } = page(1);
    c.handle({ type: "focus", id: T1 });
    window.dispatchEvent(new Event("wheel"));
    vi.advanceTimersByTime(5000);
    expect(s).toEqual({ y: 0, calls: 1 });
  });
});
