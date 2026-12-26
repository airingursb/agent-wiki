// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeSlides, fit, slidesOf, startSlides } from "../src/bridge/slides.js";
import { parseBridgeMessage } from "../src/protocol.js";

const DECK = `
  <section class="slide"><h1>Q4  <em>review</em></h1><aside class="notes">Say hi.</aside></section>
  <section class="slide"><p>No heading</p>
    <section class="slide">nested</section>
    <aside class="notes"><p>One</p><ul><li>Two</li><li>Three</li></ul></aside></section>
  <section class="slide"><h2>End</h2></section>`;

describe("slides in the page", () => {
  beforeEach(() => {
    document.body.innerHTML = DECK;
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("finds the outer slides, and no deck in a page with only one", () => {
    expect(slidesOf(document)).toHaveLength(3);
    document.body.innerHTML = '<section class="slide">one</section>';
    expect(slidesOf(document)).toEqual([]);
  });

  it("reports titles and notes the shell accepts", () => {
    const items = describeSlides(slidesOf(document));
    expect(items).toEqual([
      { title: "Q4 review", notes: "Say hi." },
      { title: "", notes: "One\nTwo\nThree" },
      { title: "End", notes: "" },
    ]);
    expect(parseBridgeMessage({ awiki: 1, type: "slides", items })).toEqual({
      type: "slides",
      items,
    });
  });

  it("fits a slide on the screen without cutting it", () => {
    expect(fit({ width: 1280, height: 720 }, { width: 640, height: 720 })).toEqual({
      scale: 0.5,
      left: 0,
      top: 180,
    });
    expect(fit({ width: 400, height: 800 }, { width: 1000, height: 400 })).toEqual({
      scale: 0.5,
      left: 400,
      top: 0,
    });
  });

  it("presents one slide with attributes only, and leaves the page as it was", () => {
    const post = vi.fn();
    const s = startSlides(window, post);
    const before = document.body.innerHTML;
    s.report();
    expect(post.mock.calls.map(([m]) => m.type)).toEqual(["slides", "slide"]);
    s.handle({ type: "present", index: 1 });
    const html = document.documentElement;
    expect(html.hasAttribute("data-awiki-present")).toBe(true);
    const current = [...document.querySelectorAll("[data-awiki-current]")];
    expect(current).toEqual([slidesOf(document)[1]]);
    expect(s.presenting()).toBe(true);
    expect(post).toHaveBeenLastCalledWith({ type: "slide", index: 1 });
    s.handle({ type: "present", index: 99 });
    expect(post).toHaveBeenLastCalledWith({ type: "slide", index: 2 });
    s.handle({ type: "present", index: null });
    expect(html.hasAttribute("data-awiki-present")).toBe(false);
    expect(document.querySelector("style[data-awiki]")).toBeNull();
    expect(document.body.innerHTML).toBe(before);
  });

  it("passes keys on only while presenting, and never what is typed in a field", () => {
    const post = vi.fn();
    const s = startSlides(window, post);
    s.report();
    const press = (key: string, target: Element = document.body, init = {}) => {
      const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const keys = () => post.mock.calls.filter(([m]) => m.type === "key").map(([m]) => m.key);
    expect(press("ArrowRight")).toBe(false);
    s.handle({ type: "present", index: 0 });
    expect(press("ArrowRight")).toBe(true);
    expect(press("C")).toBe(true);
    expect(press("x")).toBe(false);
    expect(press("c", document.body, { metaKey: true })).toBe(false);
    const field = document.createElement("input");
    document.body.append(field);
    expect(press("c", field)).toBe(false);
    expect(keys()).toEqual(["ArrowRight", "c"]);
    s.handle({ type: "present", index: null });
  });

  it("ignores places that aren't slide numbers", () => {
    const post = vi.fn();
    const s = startSlides(window, post);
    s.report();
    post.mockClear();
    for (const index of [-1, 1.5, "2", undefined]) s.handle({ type: "slide-to", index });
    expect(post).not.toHaveBeenCalled();
    expect(s.handle({ type: "scroll-to" })).toBe(false);
  });
});
