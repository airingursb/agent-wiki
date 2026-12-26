/**
 * Mermaid diagrams in a page body (§14.2, D43): where they are and what their
 * source is. Finding them is pure and shared by the rendition (which gives
 * agents the source) and the server (which draws them).
 */
import { type ChildNode, type Element, isTag, isText } from "domhandler";
import { parseDocument } from "htmlparser2";

export interface PageDiagram {
  /** Mermaid source, as the author wrote it. */
  source: string;
  /** The element in the body, `[start, end)`. */
  start: number;
  end: number;
  /** The element's id and its other classes, to keep on what replaces it. */
  id: string | null;
  classes: string[];
}

const classesOf = (el: Element) => (el.attribs.class ?? "").split(/\s+/).filter(Boolean);

/** A `<pre>` or `<div>` with class `mermaid` or the attribute `data-awiki-mermaid`. */
export function isDiagram(el: Element): boolean {
  if (el.name !== "pre" && el.name !== "div") return false;
  if (el.attribs["data-awiki-mermaid"] === undefined && !classesOf(el).includes("mermaid"))
    return false;
  // Already drawn (a saved copy of a rendered page): there is no source to read.
  return !hasSvg(el.children);
}

function hasSvg(nodes: ChildNode[]): boolean {
  return nodes.some((n) => isTag(n) && (n.name === "svg" || hasSvg(n.children)));
}

/** The diagram's text: entities decoded, `<br>` kept because Mermaid labels use it. */
export function diagramSource(el: Element): string {
  const read = (nodes: ChildNode[]): string =>
    nodes
      .map((n) =>
        isText(n) ? n.data : !isTag(n) ? "" : n.name === "br" ? "<br/>" : read(n.children),
      )
      .join("");
  const lines = read(el.children)
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd()
    .split("\n");
  // Drop the indentation the HTML around it gave every line.
  const indent = Math.min(
    ...lines.filter((l) => l.trim()).map((l) => (/^[ \t]*/.exec(l)?.[0] ?? "").length),
  );
  return Number.isFinite(indent) ? lines.map((l) => l.slice(indent)).join("\n") : "";
}

/** A script that loads Mermaid, or one that calls it: the page draws its own diagrams. */
function bringsMermaid(nodes: ChildNode[]): boolean {
  return nodes.some((n) => {
    if (!isTag(n)) return false;
    if (n.name !== "script") return bringsMermaid(n.children);
    if (/mermaid/i.test(n.attribs.src ?? "")) return true;
    const code = n.children.map((c) => (isText(c) ? c.data : "")).join("");
    return /\bmermaid\s*\.\s*(?:initialize|init|run|render)\b|\bimport\b[^;\n]*mermaid/i.test(code);
  });
}

/**
 * The diagrams the server draws, in page order. Empty when the page brings its
 * own Mermaid. Nested ones count once, for the outer element.
 */
export function findDiagrams(html: string): PageDiagram[] {
  if (!/mermaid/i.test(html)) return [];
  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true });
  if (bringsMermaid(doc.children)) return [];
  const out: PageDiagram[] = [];
  const walk = (nodes: ChildNode[]) => {
    for (const n of nodes) {
      if (!isTag(n) || n.name === "template" || n.name === "svg") continue;
      if (!isDiagram(n)) {
        walk(n.children);
        continue;
      }
      if (n.startIndex === null || n.endIndex === null) continue;
      const source = diagramSource(n);
      if (!source) continue;
      out.push({
        source,
        start: n.startIndex,
        end: n.endIndex + 1,
        id: n.attribs.id ?? null,
        classes: classesOf(n).filter((c) => c !== "mermaid"),
      });
    }
  };
  walk(doc.children);
  return out;
}
