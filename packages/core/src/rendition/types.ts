/**
 * A rendition is what agents read: one Markdown document per page version,
 * plus data pulled out of the page and notes on how well the conversion went.
 * It is for reading, not for round-tripping back to HTML.
 */
export type PageKind = "html" | "md" | "slides" | "app";

export interface Rendition {
  title: string | null;
  markdown: string;
  data: RenditionData[];
  checks: RenditionCheck[];
}

export type RenditionData =
  | {
      kind: "table";
      id: string;
      caption: string | null;
      columns: string[];
      rows: string[][];
    }
  | { kind: "json"; id: string; value: unknown };

export type CheckCode =
  | "empty"
  | "no_title"
  | "image_missing_alt"
  | "script_generated"
  | "invalid_json_data"
  | "unrendered_graphics"
  /** A Mermaid diagram that couldn't be drawn; readers see its source (D43). */
  | "invalid_diagram"
  | "unsupported_kind";

export interface RenditionCheck {
  code: CheckCode;
  level: "info" | "warn";
  message: string;
}
