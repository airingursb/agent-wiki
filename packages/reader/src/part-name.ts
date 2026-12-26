/** What a part of a page is called, for people (§11.1). */
import type { Anchor, ElementAnchor } from "@awiki/core/anchors";

const NAMES: Record<string, string> = {
  tr: "Table row",
  table: "Table",
  thead: "Table head",
  tbody: "Table rows",
  td: "Table cell",
  th: "Table cell",
  p: "Paragraph",
  li: "List item",
  ul: "List",
  ol: "List",
  dl: "List",
  img: "Picture",
  picture: "Picture",
  figure: "Figure",
  figcaption: "Caption",
  video: "Video",
  audio: "Audio",
  svg: "Drawing",
  canvas: "Drawing",
  pre: "Code",
  code: "Code",
  blockquote: "Quote",
  button: "Button",
  form: "Form",
  input: "Field",
  textarea: "Field",
  select: "Field",
  details: "Details",
  nav: "Menu",
  header: "Header",
  footer: "Footer",
  aside: "Aside",
  section: "Section",
  article: "Section",
  main: "Section",
};

export function partName(tag: string): string {
  return NAMES[tag] ?? (/^h[1-6]$/.test(tag) ? "Heading" : "Part of the page");
}

export interface PartInWords {
  /** `Table row`; null for a page anchor. */
  what: string;
  /** Text of it, written by the page's author. */
  text: string | null;
  under: string | null;
  icon: "text" | "part" | "picture" | "slide";
}

/** An anchor as the comments panel shows it, or null for the page as a whole. */
export function inWords(anchor: Anchor): PartInWords | null {
  switch (anchor.type) {
    case "page":
      return null;
    case "text":
      return {
        what: "Text",
        text: anchor.quote.exact,
        under: anchor.heading ?? null,
        icon: "text",
      };
    case "element":
      return element(anchor);
    case "image":
      return {
        what: anchor.rect ? "Picture, marked area" : "Picture",
        text: null,
        under: null,
        icon: "picture",
      };
    case "slide": {
      const n = `Slide ${anchor.index + 1}`;
      const a = anchor.anchor ? inWords(anchor.anchor) : null;
      return a ? { ...a, under: n } : { what: n, text: null, under: null, icon: "slide" };
    }
  }
}

function element(a: ElementAnchor): PartInWords {
  return {
    what: partName(a.tag),
    text: a.text || null,
    under: a.heading ?? null,
    icon: a.tag === "img" || a.tag === "svg" ? "picture" : "part",
  };
}
