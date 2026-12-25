/**
 * What the search indexer writes for one page, and the tag that says which
 * code wrote it (§13.2, D39). Kept apart from the indexer's I/O so that
 * `test/search/indexer-revision.test.ts` can fingerprint the output.
 */
import { chunkMarkdown, indexTerms, pageRefs, RENDITION_REVISION, VERSION } from "@awiki/core";

/**
 * Bump when `indexRows` gives different rows or refs for the same Markdown:
 * chunking, terms, the title row, links. The guard test fails until you do.
 */
export const INDEXER_REVISION = 1;

/**
 * `<indexer revision>/<core version>+r<rendition revision>`, e.g. `1/0.1.0+r1`.
 * The indexer renders pages itself, so a change to the rendition (which does
 * not always bump the package version) must reindex too.
 */
export function indexerTag(revision = INDEXER_REVISION, rendition = RENDITION_REVISION): string {
  return `${revision}/${VERSION}+r${rendition}`;
}

/** Stored in `search_pages.indexer`; a page indexed with another tag is indexed again. */
export const INDEXER = indexerTag();

export interface IndexRow {
  ordinal: number;
  heading: string | null;
  text: string;
  terms: string;
}

/** The chunks of one page (row 0 is the title) and the pages it links to. */
export function indexRows(
  title: string,
  slug: string,
  markdown: string,
): { rows: IndexRow[]; refs: { ids: string[]; addresses: string[] } } {
  const rows: IndexRow[] = [
    { ordinal: 0, heading: null, text: title, terms: indexTerms(`${title}\n${slug}`) },
    ...chunkMarkdown(markdown).map((c, i) => ({
      ordinal: i + 1,
      heading: c.heading,
      text: c.text,
      terms: indexTerms(`${c.title ?? ""}\n${c.text}`),
    })),
  ];
  return { rows, refs: pageRefs(markdown) };
}
