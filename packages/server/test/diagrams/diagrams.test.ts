import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Diagrams, DiagramWorker, MAX_DIAGRAMS } from "../../src/diagrams/index.js";

const worker = new DiagramWorker();
const d = new Diagrams(worker);
afterAll(() => worker.close());

const pre = (source: string, attrs = 'class="mermaid"') => `<pre ${attrs}>${source}</pre>`;

/** A module with a `render` that answers by what the source says. */
function fakePele(): string {
  const file = join(mkdtempSync(join(tmpdir(), "awiki-pele-")), "pele.mjs");
  writeFileSync(
    file,
    `export function render(source) {
      if (source === "hang") for (;;);
      if (source === "exit") process.exit(1);
      return { svg: '<svg style="max-width:100%">' + source + "</svg>", width: 100 };
    }`,
  );
  return pathToFileURL(file).href;
}

describe("drawing the diagrams of a page (§14.2, D43)", () => {
  it("puts the drawing and its source where the element was, and touches nothing else", async () => {
    const before = "<!DOCTYPE html>\r\n<HTML><body class=x><h1>请求</h1>\n";
    const after = "\n<p>After &amp; more</p></body></HTML>";
    const page = before + pre("flowchart LR\n  A[请求] --&gt; B{Cached?}") + after;
    const out = await d.render(page);
    expect(out.startsWith(before)).toBe(true);
    expect(out.endsWith(after)).toBe(true);
    const middle = out.slice(before.length, out.length - after.length);
    expect(middle).toMatch(/<figure class="awiki-diagram"><div class="awiki-diagram-view"><svg /);
    expect(middle).toContain("请求");
    expect(middle).toMatch(/style="min-width:\d+px;/);
    expect(middle).toContain("<summary>Diagram source</summary>");
    expect(middle).toContain("A[请求] --&#62; B{Cached?}</code>");
    expect(middle).not.toContain("<script");
  });

  it("uses the wiki's colours unless the page sets its own", async () => {
    const out = await d.render(
      pre("flowchart LR\nA[var#40;--pele-bg,red#41;] --&gt; B") + pre("pie\n&quot;a&quot; : 1"),
    );
    // Fallbacks only, so a page's own `--pele-*` still wins.
    expect(out).toContain("var(--pele-surface,light-dark(#eef2fd,#222b45))");
    expect(out).toContain("var(--pele-series-1,light-dark(#2f5bd3,#7f9ff5))");
    expect(out).not.toMatch(/--pele-[a-z0-9-]+:/);
    // Every colour Pele falls back to has one of ours.
    expect(out).not.toMatch(/<[^>]*var\(--pele-[a-z0-9-]+,#/);
    expect(out).toMatch(/>var\(--pele-bg,red\)</);
  });

  it("keeps the element's id and other classes, and adds the style once", async () => {
    const out = await d.render(
      pre("pie\n&quot;a&quot; : 1", 'id="cost" class="mermaid wide"') +
        pre("pie\n&quot;b&quot; : 1"),
    );
    expect(out).toContain('<figure id="cost" class="awiki-diagram wide">');
    expect(out.match(/<style data-awiki-diagrams>/g)).toHaveLength(1);
    expect(out.match(/<figure/g)).toHaveLength(2);
  });

  it("gives two diagrams different element ids", async () => {
    const titled = (t: string) => pre(`flowchart LR\naccTitle: ${t}\nA--&gt;B`);
    const out = await d.render(titled("one") + titled("two"));
    const svgs = out.match(/<svg[\s\S]*?<\/svg>/g) ?? [];
    expect(svgs).toHaveLength(2);
    const ids = svgs.map((s) => new Set([...s.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
    expect(ids[0]?.size).toBeGreaterThan(0);
    for (const id of ids[0] ?? []) expect(ids[1]?.has(id)).toBe(false);
  });

  it("shows the source and the line of a mistake, and reports it without the author's text", async () => {
    const page =
      pre("pie\n&quot;a&quot; : 1") +
      pre("flowchart LR\nA --&gt; B\nsecret[") +
      pre("no such thing");
    const out = await d.render(page);
    expect(out).toContain("This diagram has a mistake on line 3, so its source is shown instead.");
    expect(out).toContain("secret[</code>");
    expect(out).toContain("This diagram isn't a diagram type we know");
    const checks = await d.checks(page);
    expect(checks).toEqual([
      {
        code: "invalid_diagram",
        level: "warn",
        message: "Mermaid diagram 2 has a mistake on line 3, so readers see its source instead.",
      },
      {
        code: "invalid_diagram",
        level: "warn",
        message:
          "Mermaid diagram 3 isn't a diagram type we know, so readers see its source instead.",
      },
    ]);
  });

  it("escapes everything that comes from the source", async () => {
    const evil = "&lt;img src=x onerror=alert(1)&gt;";
    const out = await d.render(
      pre(`flowchart LR\nA["${evil}"]\nclick A "javascript:alert(1)"`) +
        pre(`flowchart LR\nA[${evil}`) +
        pre("pie", `class="mermaid x&quot;&gt;&lt;b&gt;" id="&quot;&gt;&lt;b&gt;"`),
    );
    expect(out).not.toMatch(/<img|<b>/);
    expect(out).not.toMatch(/href="javascript:/i);
  });

  it("returns pages without diagrams, or with their own Mermaid, byte for byte", async () => {
    for (const page of [
      "<p>nothing about it</p>",
      "<p>mermaid</p>",
      `<script src="https://cdn.example/mermaid.min.js"></script>${pre("flowchart LR\nA--&gt;B")}`,
    ]) {
      expect(await d.render(page)).toBe(page);
      expect(await d.checks(page)).toEqual([]);
    }
  });

  it("stops at the per-page limit", async () => {
    const page = Array.from({ length: MAX_DIAGRAMS + 1 }, () => pre("pie\n&quot;a&quot; : 1")).join(
      "",
    );
    const out = await d.render(page);
    expect(out.match(/<svg /g)).toHaveLength(MAX_DIAGRAMS);
    expect(out).toContain("This diagram is too large to draw");
  });
});

describe("the diagram worker", () => {
  it("stops a diagram that takes too long and draws the next one", async () => {
    const w = new DiagramWorker({ module: fakePele(), timeoutMs: 300 });
    const own = new Diagrams(w);
    const page = pre("hang") + pre("fine");
    const out = await own.render(page);
    expect(out).toContain("This diagram took too long to draw");
    expect(out).toContain(">fine</svg>");
    // Depends on the machine, so it is no check.
    expect(await own.checks(page)).toEqual([]);
    await w.close();
  });

  it("survives a worker that dies", async () => {
    const w = new DiagramWorker({ module: fakePele() });
    expect(await w.draw("exit", "x")).toEqual({ ok: false, reason: "limit" });
    expect(await w.draw("fine", "x")).toMatchObject({ ok: true });
    await w.close();
  });

  it("leaves the page as it is, and says so once in the log, when Pele can't be loaded", async () => {
    const logged: string[] = [];
    const w = new DiagramWorker({ module: "file:///no/such/pele.mjs" });
    const own = new Diagrams(w, undefined, (m) => logged.push(m));
    const page = pre("my private text");
    expect(await own.render(page)).toBe(page);
    expect(logged).toEqual(["diagrams: could not draw (Error)"]);
  });

  it("draws the same source once, and forgets the oldest when the cache is full", async () => {
    let drawn = 0;
    const counting = {
      draw: async (source: string) => {
        drawn++;
        return { ok: true as const, svg: `<svg>${source}</svg>`, width: 1 };
      },
    } as unknown as DiagramWorker;
    const own = new Diagrams(counting, 40);
    await Promise.all([own.render(pre("aaaaa")), own.render(pre("aaaaa"))]);
    expect(drawn).toBe(1);
    await own.render(pre("bbbbb"));
    await own.render(pre("aaaaa"));
    expect(drawn).toBe(2);
    await own.render(pre("ccccc")); // third of 16 characters each: b goes, a was used last
    await own.render(pre("aaaaa"));
    expect(drawn).toBe(3);
    await own.render(pre("bbbbb"));
    expect(drawn).toBe(4);
  });
});
