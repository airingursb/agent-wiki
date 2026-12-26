/**
 * Mermaid diagrams in pages (§14.2, D43): replaces each one with its drawing
 * and its source when a page is served, and says which ones can't be drawn.
 * The stored body is never changed.
 */
import { createHash } from "node:crypto";
import { findDiagrams, type PageDiagram, type RenditionCheck } from "@awiki/core";
import { escapeHtml } from "../http/html.js";
import { BACKGROUND, withPalette } from "./palette.js";
import { DiagramWorker, type DrawFailure, type Drawing } from "./worker.js";

export { DiagramWorker, type Drawing, PELE_VERSION } from "./worker.js";

/** Per page (§14.2). */
export const MAX_DIAGRAMS = 100;
export const MAX_PAGE_SVG = 10 * 1024 * 1024;
/** Characters of SVG kept in memory for the next reader. */
const CACHE_CHARS = 32 * 1024 * 1024;

const STYLE = `<style data-awiki-diagrams>
.awiki-diagram{margin:1em 0}
.awiki-diagram-view{overflow-x:auto}
.awiki-diagram-view>svg{display:block;background:${BACKGROUND};border-radius:4px}
.awiki-diagram details{margin-top:.5em;font-size:.875em}
.awiki-diagram summary{cursor:pointer}
.awiki-diagram pre{overflow-x:auto;white-space:pre;text-align:left}
</style>`;

export class Diagrams {
  /** By source; drawings in progress are shared too. Oldest first, for eviction. */
  private readonly cache = new Map<string, { drawing: Promise<Drawing>; size: number }>();
  private size = 0;

  constructor(
    private readonly worker = new DiagramWorker(),
    private readonly cacheChars = CACHE_CHARS,
    private readonly log: (message: string) => void = console.error,
  ) {}

  private draw(source: string): Promise<Drawing> {
    const key = createHash("sha256").update(source).digest("hex");
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit.drawing;
    }
    const entry = { drawing: this.worker.draw(source, `awd-${key.slice(0, 12)}`), size: 0 };
    this.cache.set(key, entry);
    entry.drawing.then(
      (d) => {
        if (this.cache.get(key) !== entry) return;
        entry.size = d.ok ? d.svg.length : 64;
        this.size += entry.size;
        for (const [k, e] of this.cache) {
          if (this.size <= this.cacheChars) break;
          if (e.size === 0) continue; // still being drawn
          this.cache.delete(k);
          this.size -= e.size;
        }
      },
      () => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
      },
    );
    return entry.drawing;
  }

  /** The page's diagrams and what became of each. */
  private async drawAll(html: string): Promise<{ at: PageDiagram; drawing: Drawing }[]> {
    const found = findDiagrams(html);
    const out: { at: PageDiagram; drawing: Drawing }[] = [];
    let total = 0;
    for (const at of found) {
      let drawing: Drawing = { ok: false, reason: "limit" };
      if (out.length < MAX_DIAGRAMS && total < MAX_PAGE_SVG) {
        drawing = await this.draw(at.source);
        if (drawing.ok) total += drawing.svg.length;
      }
      out.push({ at, drawing });
    }
    return out;
  }

  /** The page as readers get it. Never fails: a page without drawings beats no page. */
  async render(html: string): Promise<string> {
    const all = await this.tryDrawAll(html);
    if (all.length === 0) return html;
    let out = "";
    let from = 0;
    for (const [i, { at, drawing }] of all.entries()) {
      out += html.slice(from, at.start) + (i === 0 ? STYLE : "") + figure(at, drawing);
      from = at.end;
    }
    return out + html.slice(from);
  }

  /** Nothing, and a line in the log, when Pele itself is missing or broken. */
  private async tryDrawAll(html: string) {
    try {
      return await this.drawAll(html);
    } catch (err) {
      // The class name only: messages can hold page text.
      this.log(`diagrams: could not draw (${err instanceof Error ? err.name : typeof err})`);
      return [];
    }
  }

  /**
   * `invalid_diagram` for each diagram the author can fix. A timeout isn't
   * reported: it depends on the machine, and a rendition must not (D42).
   */
  async checks(html: string): Promise<RenditionCheck[]> {
    const checks: RenditionCheck[] = [];
    for (const [i, { drawing }] of (await this.tryDrawAll(html)).entries()) {
      if (drawing.ok || drawing.reason === "timeout") continue;
      checks.push({
        code: "invalid_diagram",
        level: "warn",
        message: `Mermaid diagram ${i + 1} ${problem(drawing)}, so readers see its source instead.`,
      });
    }
    return checks;
  }
}

function problem(d: DrawFailure): string {
  switch (d.reason) {
    case "syntax":
      return d.line === null ? "has a mistake" : `has a mistake on line ${d.line}`;
    case "unsupported":
      return "isn't a diagram type we know";
    case "limit":
      return "is too large to draw";
    case "timeout":
      return "took too long to draw";
  }
}

/** Below this share of its natural width a diagram scrolls sideways instead of shrinking. */
const MIN_SCALE = 0.6;

function figure(at: PageDiagram, d: Drawing): string {
  const id = at.id === null ? "" : ` id="${escapeHtml(at.id)}"`;
  const cls = escapeHtml(["awiki-diagram", ...at.classes].join(" "));
  const source = `<pre><code class="language-mermaid">${escapeHtml(at.source)}</code></pre>`;
  if (!d.ok) {
    return `<figure${id} class="${cls}"><p>This diagram ${problem(d)}, so its source is shown instead.</p>${source}</figure>`;
  }
  const min = Math.round(d.width * MIN_SCALE);
  const svg = withPalette(d.svg).replace(' style="', ` style="min-width:${min}px;`);
  return `<figure${id} class="${cls}"><div class="awiki-diagram-view">${svg}</div><details><summary>Diagram source</summary>${source}</details></figure>`;
}

/** One for the process: the cache is by source, so pages and drafts can share it. */
export const diagrams = new Diagrams();
