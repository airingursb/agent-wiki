import { renderHtml } from "./html.js";
import { renderMarkdown } from "./markdown.js";
import type { PageKind, Rendition } from "./types.js";

export { isSlideDeck, renderHtml } from "./html.js";
export { extractSection, headings, renderMarkdown } from "./markdown.js";
export type * from "./types.js";

/** Converts one page version into its rendition. */
export function renderPage(kind: PageKind, body: string): Rendition {
  switch (kind) {
    case "md":
      return renderMarkdown(body);
    case "html":
      return renderHtml(body);
    case "slides":
      return renderHtml(body, { slides: true });
    case "app":
      // Web apps render their text in a browser; that happens server-side in a later milestone.
      return {
        title: null,
        markdown: "",
        data: [],
        checks: [
          {
            code: "unsupported_kind",
            level: "warn",
            message:
              "Web app pages are rendered in a headless browser, which is not available yet.",
          },
        ],
      };
  }
}
