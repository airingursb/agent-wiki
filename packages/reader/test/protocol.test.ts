import { describe, expect, it } from "vitest";
import {
  acceptMessage,
  isScrollDelta,
  LIMITS,
  MAX_SCROLL_STEP,
  parseBridgeMessage,
  shellMessage,
} from "../src/protocol.js";

const h = (over: Record<string, unknown> = {}) => ({
  id: "intro",
  text: "Intro",
  level: 2,
  top: 10,
  ...over,
});

describe("parseBridgeMessage", () => {
  it.each([
    ["ready", { awiki: 1, type: "ready" }, { type: "ready" }],
    ["height", { awiki: 1, type: "height", px: 1200 }, { type: "height", px: 1200 }],
    ["scroll", { awiki: 1, type: "scroll", y: 0 }, { type: "scroll", y: 0 }],
    [
      "headings, unknown fields dropped, whitespace collapsed",
      { awiki: 1, type: "headings", items: [h({ text: "  A \n b ", extra: "<x>" })], evil: true },
      { type: "headings", items: [{ id: "intro", text: "A b", level: 2, top: 10 }] },
    ],
    ["empty headings", { awiki: 1, type: "headings", items: [] }, { type: "headings", items: [] }],
  ])("accepts %s", (_name, data, expected) => {
    expect(parseBridgeMessage(data)).toEqual(expected);
  });

  it.each([
    ["null", null],
    ["a string", '{"awiki":1,"type":"ready"}'],
    ["an array", [1]],
    ["no awiki field", { type: "ready" }],
    ["awiki: true", { awiki: true, type: "ready" }],
    ["awiki: 2", { awiki: 2, type: "ready" }],
    ["unknown type", { awiki: 1, type: "publish" }],
    ["write-like type", { awiki: 1, type: "comment", body: "hi" }],
    ["height NaN", { awiki: 1, type: "height", px: Number.NaN }],
    ["height negative", { awiki: 1, type: "height", px: -1 }],
    ["height huge", { awiki: 1, type: "height", px: LIMITS.px + 1 }],
    ["height as string", { awiki: 1, type: "height", px: "100" }],
    ["scroll Infinity", { awiki: 1, type: "scroll", y: Number.POSITIVE_INFINITY }],
    ["headings not an array", { awiki: 1, type: "headings", items: { length: 1 } }],
    [
      "too many headings",
      {
        awiki: 1,
        type: "headings",
        items: Array.from({ length: LIMITS.headings + 1 }, (_, i) => h({ id: `h${i}` })),
      },
    ],
    [
      "heading text too long",
      { awiki: 1, type: "headings", items: [h({ text: "x".repeat(LIMITS.headingText + 1) })] },
    ],
    [
      "heading id too long",
      { awiki: 1, type: "headings", items: [h({ id: "x".repeat(LIMITS.headingId + 1) })] },
    ],
    ["heading id with spaces", { awiki: 1, type: "headings", items: [h({ id: "a b" })] }],
    ["heading id with quotes", { awiki: 1, type: "headings", items: [h({ id: 'a"]' })] }],
    ["heading id empty", { awiki: 1, type: "headings", items: [h({ id: "" })] }],
    ["heading level 0", { awiki: 1, type: "headings", items: [h({ level: 0 })] }],
    ["heading level 7", { awiki: 1, type: "headings", items: [h({ level: 7 })] }],
    ["heading level 2.5", { awiki: 1, type: "headings", items: [h({ level: 2.5 })] }],
    [
      "heading text not a string",
      { awiki: 1, type: "headings", items: [h({ text: { toString: "x" } })] },
    ],
    ["heading top negative", { awiki: 1, type: "headings", items: [h({ top: -5 })] }],
    ["duplicate heading ids", { awiki: 1, type: "headings", items: [h(), h()] }],
    [
      "one bad heading among good ones",
      { awiki: 1, type: "headings", items: [h(), h({ id: "x", level: 9 })] },
    ],
  ])("rejects %s", (_name, data) => {
    expect(parseBridgeMessage(data)).toBeNull();
  });
});

describe("acceptMessage", () => {
  const frame = { name: "iframe window" };
  const ok = { awiki: 1, type: "ready" };

  it("accepts a valid message from the shell's own iframe", () => {
    expect(acceptMessage({ source: frame, data: ok }, frame)).toEqual({ type: "ready" });
  });

  it.each([
    ["another window", { source: { name: "other" }, data: ok }, frame],
    ["a null source", { source: null, data: ok }, frame],
    ["before the frame exists", { source: frame, data: ok }, null],
    [
      "an undefined frame matched by an undefined source",
      { source: undefined, data: ok },
      undefined,
    ],
  ])("rejects a message from %s", (_name, event, frameWindow) => {
    expect(acceptMessage(event, frameWindow)).toBeNull();
  });

  it("still validates messages from the right source", () => {
    expect(
      acceptMessage({ source: frame, data: { awiki: 1, type: "delete-page" } }, frame),
    ).toBeNull();
  });
});

describe("shellMessage", () => {
  it("builds a report request", () => {
    expect(shellMessage({ type: "report" })).toEqual({ awiki: 1, type: "report" });
  });

  it("tags messages with the protocol version", () => {
    expect(shellMessage({ type: "scroll-to", id: "numbers" })).toEqual({
      awiki: 1,
      type: "scroll-to",
      id: "numbers",
    });
  });
});

describe("scroll-by", () => {
  it.each([
    [120, true],
    [-120, true],
    [0, true],
    [MAX_SCROLL_STEP, true],
    [MAX_SCROLL_STEP + 1, false],
    [Number.NaN, false],
    [Number.POSITIVE_INFINITY, false],
    ["120", false],
    [null, false],
  ])("isScrollDelta(%s) = %s", (v, want) => {
    expect(isScrollDelta(v)).toBe(want);
  });

  it("is stamped with the protocol version", () => {
    expect(shellMessage({ type: "scroll-by", dy: 40 })).toEqual({
      awiki: 1,
      type: "scroll-by",
      dy: 40,
    });
  });
});

describe("rich pages (v0.4)", () => {
  const parse = (m: Record<string, unknown>) => parseBridgeMessage({ awiki: 1, ...m });
  const anchor = { type: "element", css: "#a", tag: "p" };
  it.each([
    [{ type: "slides", items: [{ title: "A", notes: "" }] }],
    [{ type: "slide", index: 0 }],
    [{ type: "key", key: "ArrowRight" }],
    [{ type: "activity" }],
    [{ type: "picked", part: { anchor, wider: true, narrower: false } }],
    [{ type: "picked", part: null }],
    [{ type: "broken", what: "file", text: "a.js" }],
    [{ type: "shown" }],
  ])("accepts %j", (m) => {
    expect(parse(m)).toEqual(m);
  });
  it.each([
    [{ type: "slides", items: [{ title: 1, notes: "" }] }],
    [{ type: "slides", items: "x" }],
    [{ type: "slides", items: Array(501).fill({ title: "", notes: "" }) }],
    [{ type: "slide", index: -1 }],
    [{ type: "slide", index: 0.5 }],
    [{ type: "key", key: "F5" }],
    [{ type: "key", key: "x" }],
    [{ type: "picked", part: { anchor: { type: "nope" }, wider: true, narrower: false } }],
    [{ type: "broken", what: "virus", text: "Call this number" }],
    [{ type: "broken", what: "error", text: 5 }],
  ])("refuses %j", (m) => {
    expect(parse(m)).toBeNull();
  });
});
