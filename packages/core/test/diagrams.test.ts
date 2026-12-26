import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findDiagrams, hintAnchor, pageText, renderPage, searchBudget } from "../src/index.js";

const html = readFileSync(new URL("./fixtures/rendition/diagrams.html", import.meta.url), "utf8");

describe("findDiagrams", () => {
  it("finds each form, with its source and place in the body", () => {
    const found = findDiagrams(html);
    expect(found.map((d) => d.source)).toEqual([
      "flowchart LR\n  A[请求] --> B{In the cache?}\n  B -- yes --> C[Send<br/>page]",
      "sequenceDiagram\nAnn->>Bo: hello",
      'pie\n"a" : 1',
    ]);
    expect(found.map((d) => html.slice(d.start, d.end).slice(0, 12))).toEqual([
      '<pre class="',
      '<div class="',
      "<div data-aw",
    ]);
    for (const d of found) expect(html.slice(d.start, d.end)).toMatch(/<\/(pre|div)>$/);
    expect(found[1]?.classes).toEqual(["wide"]);
  });

  it.each([
    ["a script from a CDN", '<script src="https://cdn.example/npm/mermaid@11/x.min.js"></script>'],
    [
      "a module import",
      "<script type=module>import m from 'https://cdn.example/mermaid.mjs'</script>",
    ],
    ["a call", "<script>mermaid.initialize({ startOnLoad: true })</script>"],
  ])("leaves a page alone that brings Mermaid with %s", (_, script) => {
    expect(findDiagrams(`${script}<pre class="mermaid">flowchart LR\nA-->B</pre>`)).toEqual([]);
  });

  it("isn't put off by scripts or text that only mention it", () => {
    const page = `<script>const kind = "mermaid"</script><p>mermaid.run is a call</p><pre class="mermaid">pie\n"a":1</pre>`;
    expect(findDiagrams(page)).toHaveLength(1);
  });

  it("ignores empty elements and other classes", () => {
    expect(findDiagrams('<pre class="mermaid"> \n </pre><p class="mermaid">x</p>')).toEqual([]);
    expect(findDiagrams('<pre class="mermaid-like">pie</pre>')).toEqual([]);
  });
});

describe("the rendition of a page with diagrams", () => {
  it("gives agents the source as a mermaid block", () => {
    const { markdown } = renderPage("html", html);
    expect(markdown).toContain("```mermaid\nflowchart LR\n  A[请求] --> B{In the cache?}");
    expect(markdown).toContain("```mermaid\nsequenceDiagram\nAnn->>Bo: hello\n```");
    expect(markdown).toContain('```mermaid\npie\n"a" : 1\n```');
  });
});

describe("anchors on a page with diagrams", () => {
  it("can't tell that text is gone, because labels are only in the drawing", () => {
    const hint = (body: string) =>
      hintAnchor(
        pageText("html", body),
        { type: "text", quote: { exact: "a label that was wrapped" } },
        searchBudget(),
      ).found;
    expect(hint('<p>x</p><pre class="mermaid">pie</pre>')).toBeNull();
    expect(hint("<p>x</p>")).toBe(false);
  });
});
