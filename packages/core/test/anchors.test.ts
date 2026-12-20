import { describe, expect, it } from "vitest";
import {
  describeAnchor,
  isReactionName,
  parseAnchor,
  REACTION_EMOJI,
  REACTIONS,
} from "../src/index.js";

describe("parseAnchor", () => {
  const ok = [
    { type: "page" },
    { type: "text", quote: { exact: "p99 latency" } },
    {
      type: "text",
      quote: {
        exact: "p99 latency dropped by 18%",
        prefix: "Summary\n",
        suffix: " after the cache",
      },
      position: { start: 1042, end: 1068 },
      heading: "Summary",
    },
    { type: "element", css: "table.metrics tr:nth-child(3)", tag: "tr", text: "eu | west 15" },
    { type: "element", css: "#a", tag: "div", rect: { x: 0, y: 0.5, w: 1, h: 0.1 } },
    { type: "image", src: "ast_aaaaaaaaaaaa", rect: { x: 0.1, y: 0.55, w: 0.4, h: 0.2 } },
    { type: "slide", index: 3 },
    { type: "slide", index: 0, anchor: { type: "text", quote: { exact: "x" } } },
  ];
  it.each(ok.map((a) => [a.type, a]))("accepts a %s anchor as given", (_t, a) => {
    expect(parseAnchor(a)).toEqual(a);
  });

  const bad: [string, unknown][] = [
    ["not an object", "page"],
    ["an array", [{ type: "page" }]],
    ["an unknown type", { type: "video" }],
    ["unknown keys", { type: "page", x: 1 }],
    ["an empty quote", { type: "text", quote: { exact: "" } }],
    ["a long quote", { type: "text", quote: { exact: "x".repeat(1001) } }],
    ["long context", { type: "text", quote: { exact: "x", prefix: "y".repeat(33) } }],
    [
      "a backwards position",
      { type: "text", quote: { exact: "x" }, position: { start: 5, end: 2 } },
    ],
    [
      "a fractional offset",
      { type: "text", quote: { exact: "x" }, position: { start: 0.5, end: 2 } },
    ],
    ["a bad tag", { type: "element", css: "a", tag: "A<b" }],
    ["a rect out of range", { type: "image", src: "x", rect: { x: 0, y: 0, w: 2, h: 1 } }],
    ["a NaN rect", { type: "image", src: "x", rect: { x: Number.NaN, y: 0, w: 1, h: 1 } }],
    ["a nested slide", { type: "slide", index: 0, anchor: { type: "slide", index: 1 } }],
    ["a nested page", { type: "slide", index: 0, anchor: { type: "page" } }],
    ["a huge slide index", { type: "slide", index: 10_000 }],
  ];
  it.each(bad)("rejects %s", (_name, a) => {
    expect(parseAnchor(a)).toBeNull();
  });
});

describe("describeAnchor", () => {
  it("puts anchors into words (§11.4)", () => {
    expect(describeAnchor({ type: "page" })).toBe("on the whole page");
    expect(
      describeAnchor({
        type: "text",
        quote: { exact: "p99 latency dropped by 18%" },
        heading: "Summary",
      }),
    ).toBe('on text "p99 latency dropped by 18%" under heading "Summary"');
    expect(
      describeAnchor({
        type: "element",
        css: "tr",
        tag: "tr",
        text: "eu | west 15",
        heading: "Numbers",
      }),
    ).toBe('on element <tr> "eu | west 15" under heading "Numbers"');
    expect(
      describeAnchor({ type: "image", src: "ast_x", rect: { x: 0.1, y: 0.55, w: 0.4, h: 0.2 } }),
    ).toBe("on region 40%×20% at (10%, 55%) of image ast_x");
    expect(
      describeAnchor({ type: "slide", index: 2, anchor: { type: "image", src: "a.png" } }),
    ).toBe("on slide 3, on image a.png");
  });
});

describe("reactions", () => {
  it("are a fixed set with an emoji each (D32)", () => {
    expect(REACTIONS).toHaveLength(9);
    for (const r of REACTIONS) expect(REACTION_EMOJI[r]).toBeTruthy();
    expect(isReactionName("+1")).toBe(true);
    expect(isReactionName("thumbsup")).toBe(false);
  });
});
