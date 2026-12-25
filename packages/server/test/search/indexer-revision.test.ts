/**
 * Guards INDEXER_REVISION (#164), the way core's rendition-revision test
 * guards RENDITION_REVISION. A page is indexed again only when its stored
 * indexer tag differs, so a change to the rows without a bump would leave
 * every existing page indexed the old way.
 *
 * `fixtures/search/revisions.json` maps each revision to the sha256 of what
 * `indexRows` makes of the inputs below. The inputs are Markdown, not page
 * bodies: changes to `renderPage` are RENDITION_REVISION's business and must
 * not move this digest. When this test fails because the output changed:
 *   1. bump INDEXER_REVISION in `src/search/index-rows.ts`;
 *   2. add the new revision and the digest printed below to revisions.json.
 * Never edit the digest of an existing revision. The one exception is adding
 * inputs without touching the indexing code: check that the old inputs still
 * give the stored digest, then replace the current revision's digest.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { RENDITION_REVISION, VERSION } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { INDEXER, INDEXER_REVISION, indexerTag, indexRows } from "../../src/search/index-rows.js";

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/search/${name}`, import.meta.url), "utf8");

/** Long enough to be split by size and to have one block split on its own. */
function long(): string {
  const para = (n: number) =>
    `Paragraph ${n} about latency, throughput and the cache. `.repeat(6).trim();
  const out = ["# Long page", ""];
  for (let n = 0; n < 40; n++) out.push(para(n), "");
  out.push("## One huge block", "", `${"word ".repeat(900).trim()}`, "");
  return out.join("\n");
}

const INPUTS: Array<[title: string, slug: string, markdown: string]> = [
  ["Quarterly review", "quarterly-review", fixture("notes.md")],
  ["季度总结", "ji-du-zong-jie", "## 结论\n\n本季度接口延迟下降了三成。"],
  ["Long page", "long-page", long()],
  ["Empty", "empty", ""],
  ["Only a heading", "only-heading", "# Only a heading\n"],
];

function indexDigest(): string {
  const all = INPUTS.map(([title, slug, md]) => indexRows(title, slug, md));
  return createHash("sha256").update(JSON.stringify(all)).digest("hex");
}

// Not a .snap file: `vitest -u` must not be able to update it without a bump.
const stored = JSON.parse(fixture("revisions.json")) as { revisions: Record<string, string> };

describe("INDEXER_REVISION", () => {
  it("is the latest revision on record", () => {
    const latest = Math.max(...Object.keys(stored.revisions).map(Number));
    expect(
      INDEXER_REVISION,
      `add revision ${INDEXER_REVISION} with digest ${indexDigest()} to test/fixtures/search/revisions.json`,
    ).toBe(latest);
  });

  it("changes whenever the indexed rows of the inputs do", () => {
    const digest = indexDigest();
    if (stored.revisions[String(INDEXER_REVISION)] === undefined) return;
    expect(
      digest,
      `indexRows output changed: bump INDEXER_REVISION in src/search/index-rows.ts to ${
        INDEXER_REVISION + 1
      } and add it to test/fixtures/search/revisions.json with digest ${digest}`,
    ).toBe(stored.revisions[String(INDEXER_REVISION)]);
  });

  it("the inputs reach every kind of row: split sections, refs, no-body pages", () => {
    const [notes, , big, empty, heading] = INPUTS.map(([t, s, m]) => indexRows(t, s, m));
    expect(notes?.refs).toEqual({
      ids: ["pg_abcdefghjkmn"],
      addresses: ["team-notes/latency-2026"],
    });
    expect(notes?.rows[1]?.heading).toBeNull(); // text before the first heading
    expect(new Set(big?.rows.map((r) => r.heading)).size).toBeLessThan(big?.rows.length ?? 0);
    expect(empty?.rows).toHaveLength(1);
    expect(heading?.rows).toHaveLength(2);
  });
});

describe("INDEXER", () => {
  it("carries the indexer revision, the core version and the rendition revision", () => {
    expect(INDEXER).toBe(`${INDEXER_REVISION}/${VERSION}+r${RENDITION_REVISION}`);
    expect(indexerTag()).toBe(INDEXER);
    expect(indexerTag(INDEXER_REVISION + 1)).not.toBe(INDEXER);
    expect(indexerTag(INDEXER_REVISION, RENDITION_REVISION + 1)).not.toBe(INDEXER);
    // What servers before #164 wrote: indexed again after the upgrade.
    expect(`${INDEXER_REVISION}/${VERSION}`).not.toBe(INDEXER);
  });
});
