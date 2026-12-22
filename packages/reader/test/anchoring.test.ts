// @vitest-environment happy-dom
import type { TextAnchor } from "@awiki/core/anchors";
import { TextFinder } from "@awiki/core/find-text";
import { beforeEach, describe, expect, it } from "vitest";
import { buildIndex, rangeAt, type TextIndex, textAnchor } from "../src/bridge/text.js";
import { parseBridgeMessage, parseHighlightItems } from "../src/protocol.js";

const V1 = `<h1>Summary</h1><p>p99 latency dropped by 18% after the cache.</p>
<script>var hidden = "p99 latency";</script><h2>Notes</h2><p>The p99 latency dropped by 18% too.</p>`;

const locateText = (index: TextIndex, a: TextAnchor) => new TextFinder(index.text).find(a);

function setBody(html: string) {
  document.body.innerHTML = html;
}

describe("text anchors in the bridge (§11.2–11.3)", () => {
  beforeEach(() => setBody(V1));

  it("anchors a selection with quote, context, position and heading", () => {
    const idx = buildIndex(document);
    expect(idx.text).not.toContain("hidden");
    const p = document.querySelectorAll("p")[1] as HTMLElement;
    const text = p.firstChild as Text;
    const r = document.createRange();
    r.setStart(text, 4);
    r.setEnd(text, 30);
    const a = textAnchor(document, idx, r);
    expect(a).toMatchObject({
      type: "text",
      quote: { exact: "p99 latency dropped by 18%", suffix: " too." },
      heading: "Notes",
    });
    expect(a?.quote.prefix?.endsWith("NotesThe ")).toBe(true);
    expect(idx.text.slice(a?.position?.start, a?.position?.end)).toBe("p99 latency dropped by 18%");
  });

  it("ignores whitespace-only selections", () => {
    const idx = buildIndex(document);
    const r = document.createRange();
    const t = document.querySelector("p")?.firstChild as Text;
    r.setStart(t, 3);
    r.setEnd(t, 4);
    expect(textAnchor(document, idx, r)).toBeNull();
  });

  it("re-anchors with context first, then the nearest quote, then ignoring whitespace", () => {
    const idx = buildIndex(document);
    const second = idx.text.lastIndexOf("p99 latency");
    // Context picks the second occurrence even when the old position points at the first.
    const withContext = locateText(idx, {
      type: "text",
      quote: { exact: "p99 latency", prefix: "The ", suffix: " dropped" },
      position: { start: 0, end: 11 },
    });
    expect(withContext?.start).toBe(second);
    // Context changed: the occurrence nearest the old position wins.
    const nearest = locateText(idx, {
      type: "text",
      quote: { exact: "p99 latency", prefix: "XXX" },
      position: { start: second - 2, end: second + 9 },
    });
    expect(nearest?.start).toBe(second);
    // Whitespace changes in a later version.
    setBody("<p>p99   latency\n dropped</p>");
    const v2 = buildIndex(document);
    const loose = locateText(v2, { type: "text", quote: { exact: "p99 latency dropped" } });
    expect(v2.text.slice(loose?.start, loose?.end)).toBe("p99   latency\n dropped");
    expect(rangeAt(document, v2, loose?.start ?? 0, loose?.end ?? 0)?.toString()).toBe(
      "p99   latency\n dropped",
    );
    // Gone: orphaned.
    expect(locateText(v2, { type: "text", quote: { exact: "p95" } })).toBeNull();
  });

  it("builds ranges across element boundaries", () => {
    setBody("<p>alpha <b>beta</b> gamma</p>");
    const idx = buildIndex(document);
    const s = idx.text.indexOf("ha be");
    expect(rangeAt(document, idx, s, s + 5)?.toString()).toBe("ha be");
  });
});

describe("comment messages in the protocol (D32)", () => {
  const anchor = { type: "text", quote: { exact: "p99" } };
  it("accepts well-formed selection, anchors and thread-click messages", () => {
    expect(
      parseBridgeMessage({ awiki: 1, type: "selection", anchor, rect: { x: 1, y: 2, w: 3, h: 4 } }),
    ).toMatchObject({ type: "selection", anchor });
    expect(parseBridgeMessage({ awiki: 1, type: "selection", anchor: null })).toEqual({
      type: "selection",
      anchor: null,
      rect: null,
    });
    expect(
      parseBridgeMessage({
        awiki: 1,
        type: "anchors",
        found: [{ id: "cm_2b6d9q4r7t1v", top: 120 }],
        missing: ["cm_3c7e0r5s8v2w"],
      }),
    ).toMatchObject({ type: "anchors" });
    expect(parseBridgeMessage({ awiki: 1, type: "thread-click", id: "cm_2b6d9q4r7t1v" })).toEqual({
      type: "thread-click",
      id: "cm_2b6d9q4r7t1v",
    });
  });

  it.each([
    { type: "selection", anchor: { type: "page" }, rect: { x: 0, y: 0, w: 1, h: 1 } },
    { type: "selection", anchor, rect: null },
    { type: "selection", anchor: { ...anchor, evil: 1 }, rect: { x: 0, y: 0, w: 1, h: 1 } },
    { type: "anchors", found: [{ id: "pg_2b6d9q4r7t1v", top: 1 }], missing: [] },
    { type: "anchors", found: [], missing: ["<img>"] },
    { type: "anchors", found: [{ id: "cm_2b6d9q4r7t1v", top: -5 }], missing: [] },
    { type: "thread-click", id: "javascript:alert(1)" },
  ])("rejects %j", (msg) => {
    expect(parseBridgeMessage({ awiki: 1, ...msg })).toBeNull();
  });

  it("validates highlight lists on the bridge side", () => {
    expect(parseHighlightItems([{ id: "cm_2b6d9q4r7t1v", anchor, resolved: false }])).toHaveLength(
      1,
    );
    expect(
      parseHighlightItems([{ id: "cm_2b6d9q4r7t1v", anchor: { type: "x" }, resolved: false }]),
    ).toBeNull();
    expect(parseHighlightItems("nope")).toBeNull();
  });
});
