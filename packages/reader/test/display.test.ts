import { describe, expect, it } from "vitest";
import {
  activeHeading,
  DEFAULT_DISPLAY,
  parseDisplay,
  railIndexAt,
  showToc,
  tickWidth,
  tocItems,
} from "../src/display.js";

describe("parseDisplay", () => {
  it.each([
    [undefined, DEFAULT_DISPLAY],
    [null, DEFAULT_DISPLAY],
    ["full", DEFAULT_DISPLAY],
    [
      { header: "none", toc: "off", meta: "off", comments: "readonly", present: "off" },
      { header: "none", toc: "off", meta: "off", comments: "readonly", present: "off" },
    ],
    [{ header: "float" }, { ...DEFAULT_DISPLAY, header: "float" }],
    [{ header: "FULL", toc: 1, meta: true, comments: "OFF" }, DEFAULT_DISPLAY],
  ])("%j", (raw, expected) => {
    expect(parseDisplay(raw)).toEqual(expected);
  });
});

describe("showToc", () => {
  it.each([
    ["auto", 0, false],
    ["auto", 2, false],
    ["auto", 3, true],
    ["on", 0, false],
    ["on", 1, true],
    ["off", 10, false],
  ] as const)("toc=%s with %i headings → %s", (toc, n, expected) => {
    expect(showToc({ ...DEFAULT_DISPLAY, toc }, n)).toBe(expected);
  });
});

describe("tocItems", () => {
  it("indents relative to the shallowest level, caps depth and skips empty headings", () => {
    const hs = [
      { id: "a", text: "A", level: 2, top: 0 },
      { id: "b", text: "B", level: 3, top: 10 },
      { id: "e", text: "", level: 3, top: 15 },
      { id: "c", text: "C", level: 6, top: 20 },
      { id: "d", text: "D", level: 2, top: 30 },
    ];
    expect(tocItems(hs)).toEqual([
      { id: "a", text: "A", depth: 0 },
      { id: "b", text: "B", depth: 1 },
      { id: "c", text: "C", depth: 3 },
      { id: "d", text: "D", depth: 0 },
    ]);
  });

  it("is empty for no headings", () => {
    expect(tocItems([])).toEqual([]);
  });
});

describe("activeHeading", () => {
  const hs = [
    { id: "a", text: "A", level: 1, top: 0 },
    { id: "b", text: "B", level: 2, top: 500 },
    { id: "c", text: "C", level: 2, top: 1000 },
  ];
  it.each([
    [0, "a"],
    [419, "a"],
    [420, "b"],
    [5000, "c"],
  ])("at y=%i → %s", (y, id) => {
    expect(activeHeading(hs, y)).toBe(id);
  });
  it("is null without headings", () => {
    expect(activeHeading([], 0)).toBeNull();
  });
});

describe("TOC rail", () => {
  it.each([
    [0, 120, 3, 0],
    [39.9, 120, 3, 0],
    [40, 120, 3, 1],
    [119, 120, 3, 2],
    [-50, 120, 3, 0],
    [500, 120, 3, 2],
    [10, 0, 3, 0],
    [10, 120, 0, -1],
  ])("railIndexAt(%d, %d, %d) = %d", (y, height, count, want) => {
    expect(railIndexAt(y, height, count)).toBe(want);
  });

  it("draws top-level ticks longer than nested ones, and the current one longest", () => {
    expect(tickWidth(0, false)).toBe(14);
    expect(tickWidth(1, false)).toBe(8);
    expect(tickWidth(3, false)).toBe(8);
    expect(tickWidth(0, true)).toBe(20);
    expect(tickWidth(2, true)).toBe(20);
  });
});
