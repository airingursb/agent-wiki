import { type ChildNode, type Element, isTag, isText } from "domhandler";
import { parseDocument } from "htmlparser2";
import { diagramSource, isDiagram } from "../diagrams.js";
import type { Rendition, RenditionCheck, RenditionData } from "./types.js";

const SKIP = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "canvas",
  "svg",
  "math",
  "input",
  "select",
  "textarea",
  "button",
  "video",
  "audio",
]);
const BLOCK = new Set([
  "html",
  "body",
  "main",
  "article",
  "section",
  "header",
  "footer",
  "nav",
  "aside",
  "div",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "table",
  "hr",
  "figure",
  "figcaption",
  "details",
  "summary",
  "dl",
  "dt",
  "dd",
  "form",
  "fieldset",
  "address",
]);
const JSON_TYPES = new Set(["application/json", "application/ld+json"]);

/** Below this many characters of text, a page with scripts is probably drawn by JavaScript. */
const SCRIPT_TEXT_THRESHOLD = 200;

interface Ctx {
  data: RenditionData[];
  checks: RenditionCheck[];
  tables: number;
  jsonBlobs: number;
  imagesWithoutAlt: number;
  scripts: number;
  graphics: number;
  slideIndex: number | null;
}

function attr(el: Element, name: string): string | undefined {
  return el.attribs[name];
}

function hasClass(el: Element, name: string): boolean {
  return (attr(el, "class") ?? "").split(/\s+/).includes(name);
}

function textOf(nodes: ChildNode[]): string {
  let out = "";
  for (const n of nodes) {
    if (isText(n)) out += n.data;
    else if (isTag(n) && !SKIP.has(n.name)) out += textOf(n.children);
  }
  return out;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ");
}

function isBlock(n: ChildNode): boolean {
  return isTag(n) && (BLOCK.has(n.name) || SKIP.has(n.name) || isDiagram(n));
}

/** Scans the whole tree once for things the walk does not visit (scripts, JSON, graphics). */
function scan(nodes: ChildNode[], ctx: Ctx): void {
  for (const n of nodes) {
    if (!isTag(n)) continue;
    if (n.name === "script") {
      const type = (attr(n, "type") ?? "").toLowerCase();
      if (JSON_TYPES.has(type)) {
        const id = attr(n, "id") ?? `json-${++ctx.jsonBlobs}`;
        try {
          ctx.data.push({ kind: "json", id, value: JSON.parse(textOf(n.children)) });
        } catch {
          ctx.checks.push({
            code: "invalid_json_data",
            level: "warn",
            message: `Embedded JSON "${id}" does not parse.`,
          });
        }
      } else {
        ctx.scripts++;
      }
      continue;
    }
    if (n.name === "canvas" || n.name === "svg") ctx.graphics++;
    scan(n.children, ctx);
  }
}

function inline(nodes: ChildNode[], ctx: Ctx): string {
  let out = "";
  for (const n of nodes) {
    if (isText(n)) {
      out += collapse(n.data);
      continue;
    }
    if (!isTag(n) || SKIP.has(n.name)) continue;
    const inner = () => inline(n.children, ctx);
    switch (n.name) {
      case "br":
        out += "\\\n";
        break;
      case "strong":
      case "b":
        out += wrap(inner(), "**");
        break;
      case "em":
      case "i":
        out += wrap(inner(), "*");
        break;
      case "del":
      case "s":
        out += wrap(inner(), "~~");
        break;
      case "code":
        out += codeSpan(textOf(n.children));
        break;
      case "a": {
        const text = inner().trim();
        const href = attr(n, "href");
        out += href && !href.startsWith("javascript:") && text ? `[${text}](${href})` : text;
        break;
      }
      case "img": {
        const alt = attr(n, "alt");
        if (!alt) ctx.imagesWithoutAlt++;
        out += `![${collapse(alt ?? "").trim()}](${attr(n, "src") ?? ""})`;
        break;
      }
      default:
        // Block elements reached inline (e.g. a <div> inside a <span>) contribute their text.
        out += BLOCK.has(n.name) ? ` ${inner()} ` : inner();
    }
  }
  return out;
}

function wrap(s: string, mark: string): string {
  const t = s.trim();
  if (!t) return s;
  const lead = s.startsWith(" ") ? " " : "";
  const trail = s.endsWith(" ") ? " " : "";
  return `${lead}${mark}${t}${mark}${trail}`;
}

function codeSpan(s: string): string {
  const t = collapse(s);
  const longest = Math.max(0, ...(t.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
  return `${fence}${pad}${t}${pad}${fence}`;
}

function paragraph(s: string): string | null {
  const t = s
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .trim()
    .replace(/\\$/, "");
  return t ? t : null;
}

function indent(s: string, prefix: string, first = prefix): string {
  return s
    .split("\n")
    .map((l, i) => (i === 0 ? first : l ? prefix : prefix.trimEnd()) + l)
    .join("\n");
}

function blocks(nodes: ChildNode[], ctx: Ctx): string[] {
  const out: string[] = [];
  let run: ChildNode[] = [];
  const flush = () => {
    const p = paragraph(inline(run, ctx));
    if (p) out.push(p);
    run = [];
  };
  for (const n of nodes) {
    if (isBlock(n)) {
      flush();
      out.push(...block(n as Element, ctx));
    } else {
      run.push(n);
    }
  }
  flush();
  return out;
}

function block(el: Element, ctx: Ctx): string[] {
  if (SKIP.has(el.name)) return [];
  if (isDiagram(el)) {
    const source = diagramSource(el);
    return source ? [fence(source, "mermaid")] : [];
  }
  const heading = /^h([1-6])$/.exec(el.name);
  if (heading) {
    const t = paragraph(inline(el.children, ctx))?.replace(/\\\n/g, " ");
    return t ? [`${"#".repeat(Number(heading[1]))} ${t}`] : [];
  }
  switch (el.name) {
    case "p":
    case "figcaption":
    case "summary":
    case "dt": {
      const p = paragraph(inline(el.children, ctx));
      if (!p) return [];
      if (el.name === "figcaption") return [`*${p}*`];
      if (el.name === "summary" || el.name === "dt") return [`**${p}**`];
      return [p];
    }
    case "hr":
      return ["---"];
    case "pre":
      return [fenced(el)];
    case "blockquote": {
      const inner = blocks(el.children, ctx).join("\n\n");
      return inner ? [indent(inner, "> ")] : [];
    }
    case "ul":
    case "ol":
      return list(el, ctx);
    case "table":
      return table(el, ctx);
    case "section":
      if (ctx.slideIndex !== null && hasClass(el, "slide")) {
        ctx.slideIndex++;
        return [`<!-- slide ${ctx.slideIndex} -->`, ...blocks(el.children, ctx)];
      }
      return blocks(el.children, ctx);
    default:
      return blocks(el.children, ctx);
  }
}

function fenced(pre: Element): string {
  const code = pre.children.find((c): c is Element => isTag(c) && c.name === "code");
  const lang =
    /(?:^|\s)(?:language|lang)-([\w+-]+)/.exec(code ? (attr(code, "class") ?? "") : "")?.[1] ?? "";
  return fence(textOf(pre.children).replace(/^\n/, "").replace(/\s+$/, ""), lang);
}

function fence(text: string, lang: string): string {
  const longest = Math.max(2, ...(text.match(/`{3,}/g) ?? []).map((m) => m.length));
  const marks = "`".repeat(longest + 1);
  return `${marks}${lang}\n${text}\n${marks}`;
}

function list(el: Element, ctx: Ctx): string[] {
  const ordered = el.name === "ol";
  let n = Number(attr(el, "start") ?? 1) || 1;
  const items: string[] = [];
  for (const li of el.children) {
    if (!isTag(li) || li.name !== "li") continue;
    const marker = ordered ? `${n++}. ` : "- ";
    const body = blocks(li.children, ctx).join("\n\n") || "";
    items.push(indent(body, " ".repeat(marker.length), marker));
  }
  return items.length ? [items.join("\n")] : [];
}

function rowsOf(el: Element): Element[] {
  const rows: Element[] = [];
  for (const c of el.children) {
    if (!isTag(c)) continue;
    if (c.name === "tr") rows.push(c);
    else if (c.name === "thead" || c.name === "tbody" || c.name === "tfoot")
      rows.push(...rowsOf(c));
  }
  return rows;
}

function cell(el: Element, ctx: Ctx): string {
  return (paragraph(inline(el.children, ctx)) ?? "").replace(/\\\n/g, " ").replace(/\n/g, " ");
}

function table(el: Element, ctx: Ctx): string[] {
  const rows = rowsOf(el).map((tr) =>
    tr.children.filter((c): c is Element => isTag(c) && (c.name === "td" || c.name === "th")),
  );
  const nonEmpty = rows.filter((r) => r.length > 0);
  const first = nonEmpty[0];
  if (!first) return [];
  const width = Math.max(...nonEmpty.map((r) => r.length));
  const text = nonEmpty.map((r) => {
    const cells = r.map((c) => cell(c, ctx));
    while (cells.length < width) cells.push("");
    return cells;
  });
  const [header = [], ...body] = text;
  const captionEl = el.children.find((c): c is Element => isTag(c) && c.name === "caption");
  const caption = captionEl ? paragraph(inline(captionEl.children, ctx)) : null;

  ctx.tables++;
  ctx.data.push({
    kind: "table",
    id: attr(el, "id") ?? `table-${ctx.tables}`,
    caption,
    columns: header,
    rows: body,
  });

  const esc = (s: string) => s.replace(/\|/g, "\\|");
  const line = (cells: string[]) => `| ${cells.map(esc).join(" | ")} |`;
  const md = [line(header), `| ${header.map(() => "---").join(" | ")} |`, ...body.map(line)].join(
    "\n",
  );
  return caption ? [`*${caption}*`, md] : [md];
}

function findTag(nodes: ChildNode[], name: string): Element | null {
  for (const n of nodes) {
    if (!isTag(n)) continue;
    if (n.name === name) return n;
    const found = findTag(n.children, name);
    if (found) return found;
  }
  return null;
}

/** Element children of <body>, or of the document when there is no <body>. */
function topLevel(nodes: ChildNode[]): ChildNode[] {
  const body = findTag(nodes, "body");
  if (body) return body.children;
  const html = nodes.find((n): n is Element => isTag(n) && n.name === "html");
  return html ? html.children : nodes;
}

/** A page is a slide deck when it has two or more top-level `<section class="slide">`. */
export function isSlideDeck(html: string): boolean {
  const doc = parseDocument(html);
  let count = 0;
  for (const n of topLevel(doc.children)) {
    if (isTag(n) && n.name === "section" && hasClass(n, "slide")) count++;
  }
  return count >= 2;
}

export function renderHtml(html: string, options: { slides?: boolean } = {}): Rendition {
  const doc = parseDocument(html, { decodeEntities: true });
  const ctx: Ctx = {
    data: [],
    checks: [],
    tables: 0,
    jsonBlobs: 0,
    imagesWithoutAlt: 0,
    scripts: 0,
    graphics: 0,
    slideIndex: options.slides ? 0 : null,
  };
  scan(doc.children, ctx);

  const markdown = blocks(topLevel(doc.children), ctx)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const titleEl = findTag(doc.children, "title");
  const h1 = findTag(doc.children, "h1");
  const title =
    (titleEl && collapse(textOf(titleEl.children)).trim()) ||
    (h1 && collapse(textOf(h1.children)).trim()) ||
    null;

  const checks = ctx.checks;
  const textLength = markdown.replace(/[#*>`|\-[\]()!\s]/g, "").length;
  if (!markdown)
    checks.push({ code: "empty", level: "warn", message: "The page has no readable text." });
  if (!title)
    checks.push({ code: "no_title", level: "info", message: "No <title> or <h1> found." });
  if (ctx.imagesWithoutAlt) {
    checks.push({
      code: "image_missing_alt",
      level: "info",
      message: `${ctx.imagesWithoutAlt} image(s) have no alt text, so readers of the Markdown cannot tell what they show.`,
    });
  }
  if (ctx.scripts && textLength < SCRIPT_TEXT_THRESHOLD) {
    checks.push({
      code: "script_generated",
      level: "warn",
      message:
        "The page runs scripts and has little static text; content drawn by JavaScript is missing here.",
    });
  }
  if (ctx.graphics) {
    checks.push({
      code: "unrendered_graphics",
      level: "info",
      message: `${ctx.graphics} <svg>/<canvas> element(s) were left out of the Markdown.`,
    });
  }

  return { title, markdown: markdown ? `${markdown}\n` : "", data: ctx.data, checks };
}
