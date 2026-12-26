import { renderHtml } from "./html.js";
import { renderMarkdown } from "./markdown.js";
import type { PageKind, Rendition } from "./types.js";

export { isSlideDeck, renderHtml } from "./html.js";
export { extractSection, headings, renderMarkdown } from "./markdown.js";
export type * from "./types.js";

/**
 * The revision of what `renderPage` produces. Bump it whenever a change under
 * `rendition/` changes the output for any input: stored renditions record it
 * (through the server's `RENDERER`), and a copy made by another revision is
 * computed again on read (D42). `test/rendition-revision.test.ts` fails when
 * the rendition of the fixtures changes and this number did not.
 */
export const RENDITION_REVISION = 3;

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
      // What an app shows takes a browser: the server's render job stores it (§13.1, §14.7).
      return {
        title: null,
        markdown: "",
        data: [],
        checks: [
          {
            code: "unsupported_kind",
            level: "warn",
            message:
              "The text of this web app isn't available: the server has no browser to read it with, or hasn't got to it yet.",
          },
        ],
      };
  }
}
