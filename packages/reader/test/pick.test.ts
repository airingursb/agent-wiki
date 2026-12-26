// @vitest-environment happy-dom
import { parseAnchor } from "@awiki/core/anchors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anchorFor, around, partAt, selectorFor, startPick } from "../src/bridge/pick.js";
import { inWords } from "../src/part-name.js";
import { parseBridgeMessage } from "../src/protocol.js";

const $ = (css: string) => document.querySelector(css) as HTMLElement;
/** happy-dom has no layout, so elements get the boxes the test needs. */
const place = (el: Element, x: number, y: number, w: number, h: number) => {
  el.getBoundingClientRect = () => new DOMRect(x, y, w, h);
};

beforeEach(() => {
  document.body.innerHTML = `
    <h2>Latency</h2>
    <p>The <b>p99</b> fell.</p>
    <table><tbody>
      <tr><td>EU</td><td><a href="#x">120 ms</a></td></tr>
      <tr id="us"><td>US</td><td>90 ms</td></tr>
    </tbody></table>
    <div class="outer"><div class="inner"><img src="/assets/ast_7f3k2m9qx0ab" alt=""></div></div>
    <button id="buy">Buy</button>`;
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("what a click takes", () => {
  it("takes the block around a word, the row around a cell, and pictures as they are", () => {
    $("b").style.display = "inline";
    expect(partAt(window, $("b"))).toBe($("p"));
    expect(partAt(window, $("td a"))).toBe($("tr"));
    expect(partAt(window, $("img"))).toBe($("img"));
    expect(partAt(window, document.body)).toBeNull();
    expect(partAt(window, null)).toBeNull();
  });

  it("goes wider past wrappers of the same size, and never to the page itself", () => {
    place($("img"), 0, 0, 100, 50);
    place($(".inner"), 0, 0, 101, 50);
    place($(".outer"), 0, 0, 300, 60);
    expect(around($("img"))).toBe($(".outer"));
    expect(around($(".outer"))).toBeNull();
  });

  it("makes selectors that find only that element", () => {
    for (const el of document.body.querySelectorAll("*")) {
      const css = selectorFor(document, el);
      expect(css).not.toBeNull();
      expect([...document.querySelectorAll(css as string)]).toEqual([el]);
    }
    expect(selectorFor(document, $("#us"))).toBe("tr#us");
    document.body.insertAdjacentHTML("beforeend", '<x-y>1</x-y><a:b id="n:s"></a:b>');
    expect(selectorFor(document, $("x-y"))).toBe("x-y");
    expect(selectorFor(document, document.getElementById("n:s") as Element)).toBeNull();
  });

  it("makes anchors the API accepts, named for people", () => {
    const row = anchorFor(window, $("tr"), null);
    expect(row).toMatchObject({ type: "element", tag: "tr", heading: "Latency" });
    expect(inWords(row as never)).toMatchObject({ what: "Table row", under: "Latency" });
    const area = anchorFor(window, $("img"), { x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
    expect(area).toEqual({
      type: "image",
      src: "/assets/ast_7f3k2m9qx0ab",
      rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
    });
    expect(inWords(area as never)?.what).toBe("Picture, marked area");
    for (const a of [row, area]) expect(parseAnchor(a)).toEqual(a);
  });

  it("puts parts of a deck on their slide", () => {
    document.body.innerHTML = `<section class="slide"><h1>A</h1></section>
      <section class="slide"><p>text</p></section>`;
    const slide = document.querySelectorAll("section")[1] as Element;
    expect(anchorFor(window, slide, null)).toEqual({ type: "slide", index: 1 });
    const inside = anchorFor(window, $("p"), null);
    expect(inside).toMatchObject({
      type: "slide",
      index: 1,
      anchor: { type: "element", tag: "p" },
    });
    expect(parseAnchor(inside)).toEqual(inside);
    expect(inWords(inside as never)).toMatchObject({ what: "Paragraph", under: "Slide 2" });
  });
});

describe("picking in the page", () => {
  const at = (el: Element) => {
    document.elementFromPoint = () => el;
  };
  const fire = (type: string, target: Element, x = 0, y = 0) => {
    const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 };
    const e = type === "click" ? new MouseEvent(type, init) : new PointerEvent(type, init);
    target.dispatchEvent(e);
    return e;
  };
  const start = () => {
    const post = vi.fn();
    const pick = startPick(window, post);
    const picked = () => post.mock.calls.filter(([m]) => m.type === "picked").at(-1)?.[0].part;
    return { pick, post, picked };
  };

  it("does nothing until it is on, then keeps the page's own buttons quiet", () => {
    const { pick, picked } = start();
    const bought = vi.fn();
    $("#buy").addEventListener("click", bought);
    at($("#buy"));
    fire("click", $("#buy"));
    expect(bought).toHaveBeenCalledTimes(1);
    expect(picked()).toBeUndefined();
    pick.handle({ type: "pick", on: true });
    expect(fire("click", $("#buy")).defaultPrevented).toBe(true);
    expect(bought).toHaveBeenCalledTimes(1);
    expect(picked().anchor).toMatchObject({ type: "element", tag: "button" });
    pick.handle({ type: "pick", on: false });
    expect(document.querySelector("[data-awiki-pick]")).toBeNull();
    fire("click", $("#buy"));
    expect(bought).toHaveBeenCalledTimes(2);
  });

  it("goes wider and back", () => {
    const { pick, post, picked } = start();
    place($("tr"), 0, 0, 200, 20);
    place($("tbody"), 0, 0, 200, 40);
    place($("table"), 0, 0, 200, 60);
    pick.handle({ type: "pick", on: true });
    at($("td"));
    fire("click", $("td"));
    expect(picked()).toMatchObject({ anchor: { tag: "tr" }, wider: true, narrower: false });
    pick.handle({ type: "pick-step", to: "wider" });
    expect(picked()).toMatchObject({ anchor: { tag: "tbody" }, narrower: true });
    pick.handle({ type: "pick-step", to: "narrower" });
    expect(picked()).toMatchObject({ anchor: { tag: "tr" }, narrower: false });
    for (const [m] of post.mock.calls)
      expect(parseBridgeMessage({ awiki: 1, ...m })).not.toBeNull();
    pick.handle({ type: "pick", on: false });
  });

  it("marks an area of a picture by dragging, and moves its corners", () => {
    const { pick, picked } = start();
    const img = $("img");
    place(img, 100, 100, 200, 100);
    at(img);
    pick.handle({ type: "pick", on: true });
    fire("pointerdown", img, 120, 110);
    fire("pointermove", img, 220, 160);
    fire("pointerup", img, 220, 160);
    fire("click", img, 220, 160);
    expect(picked().anchor.rect).toEqual({ x: 0.1, y: 0.1, w: 0.5, h: 0.5 });
    fire("pointerdown", img, 220, 160);
    fire("pointermove", img, 260, 190);
    fire("pointerup", img, 260, 190);
    fire("click", img, 260, 190);
    expect(picked().anchor.rect).toEqual({ x: 0.1, y: 0.1, w: 0.7, h: 0.8 });
    // A click alone takes the whole picture.
    fire("pointerdown", img, 150, 150);
    fire("pointerup", img, 150, 150);
    fire("click", img, 150, 150);
    expect(picked().anchor).toEqual({ type: "image", src: "/assets/ast_7f3k2m9qx0ab" });
    pick.handle({ type: "pick", on: false });
  });

  it("asks the shell to stop on Escape", () => {
    const { pick, post } = start();
    pick.handle({ type: "pick", on: true });
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(post).toHaveBeenLastCalledWith({ type: "key", key: "Escape" });
    pick.handle({ type: "pick", on: false });
  });
});
