import { describe, expect, it } from "vitest";
import { type Anchor, hintAnchor, linesOf, pageText, searchBudget } from "../src/index.js";

const HTML = `<!doctype html>
<html><head><title>p99 title</title><style>.p99{}</style></head>
<body>
<h1>Summary</h1>
<p>Latency &amp; cost <b>dropped by
18%</b> after the cache.</p>
<table>
  <tr><td>eu-west</td><td>15</td></tr>
  <tr><td>eu-east</td><td>17</td></tr>
</table>
<img src="ast_chart.png" alt="chart">
</body></html>
`;
const budget = () => searchBudget(1e8);
const hint = (body: string, a: Anchor, kind: "html" | "md" | "app" = "html") => {
  const h = hintAnchor(pageText(kind, body), a, budget());
  return { found: h.found, lines: h.source && linesOf(body, h.source) };
};
const text = (exact: string): Anchor => ({ type: "text", quote: { exact } });

describe("hintAnchor (§11.3, §11.4, D17)", () => {
  it("finds text across tags and entities, with its source lines", () => {
    expect(hint(HTML, text("Latency & cost dropped by 18%"))).toEqual({
      found: true,
      lines: { start: 5, end: 6 },
    });
    expect(hint(HTML, text("Latency & cost dropped by 21% after the cache"))).toEqual({
      found: true,
      lines: { start: 5, end: 6 },
    });
  });

  it("ignores the head, as the reader does", () => {
    expect(hint(HTML, text("p99 title")).found).toBe(false);
  });

  it("finds elements by tag and text, innermost first", () => {
    const tr: Anchor = { type: "element", css: "tr:nth-child(9)", tag: "tr", text: "eu-east" };
    expect(hint(HTML, tr)).toEqual({ found: true, lines: { start: 9, end: 9 } });
    expect(hint(HTML, { ...tr, text: "us-east" })).toEqual({ found: false, lines: null });
    // Only a selector: that takes a browser.
    expect(hint(HTML, { type: "element", css: "tr", tag: "tr" }).found).toBeNull();
  });

  it("finds images by src", () => {
    expect(hint(HTML, { type: "image", src: "ast_chart.png" })).toEqual({
      found: true,
      lines: { start: 11, end: 11 },
    });
    expect(hint(HTML, { type: "image", src: "other.png" }).found).toBe(false);
  });

  it("says it can't tell instead of 'gone' when scripts may draw the page", () => {
    const page = `<div id="root"></div><script>render()</script>`;
    expect(hint(page, text("Drawn by a script")).found).toBeNull();
    // Data blocks are not scripts.
    const data = `<p>Static</p><script type="application/json">{"a":1}</script>`;
    expect(hint(data, text("Drawn by a script")).found).toBe(false);
    expect(hint("{}", text("anything at all"), "app").found).toBeNull();
  });

  it("says it can't tell when the search is over budget", () => {
    const h = hintAnchor(
      pageText("html", HTML),
      text("a quote that is not there"),
      searchBudget(1),
    );
    expect(h.found).toBeNull();
  });

  it("handles page and slide anchors, and Markdown source", () => {
    expect(hint(HTML, { type: "page" }).found).toBe(true);
    expect(hint(HTML, { type: "slide", index: 2 }).found).toBeNull();
    expect(
      hint(HTML, { type: "slide", index: 0, anchor: { type: "text", quote: { exact: "eu-west" } } })
        .found,
    ).toBe(true);
    expect(hint("# Title\n\nSome **bold** text.\n", text("**bold** text"), "md")).toEqual({
      found: true,
      lines: { start: 3, end: 3 },
    });
  });
});
