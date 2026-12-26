/**
 * Guards RENDITION_REVISION (D42). Stored renditions are reused only when
 * they were made by the same revision, so a change to the renderer's output
 * without a bump would keep serving old copies as if they were current.
 *
 * `fixtures/rendition/revisions.json` maps each revision to the sha256 of
 * what `renderPage` makes of the fixtures. When this test fails because the
 * output changed:
 *   1. bump RENDITION_REVISION in `src/rendition/index.ts`;
 *   2. add the new revision and the digest printed below to revisions.json.
 * Never edit the digest of an existing revision: that is the mistake this
 * test is here to catch.
 *
 * The one exception is adding fixtures without touching `src/rendition/`:
 * the output for every input is the same, only the digest covers more. Then
 * check that the old fixture list still gives the stored digest, and replace
 * the digest of the current revision with the one printed below.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type PageKind, RENDITION_REVISION, renderPage } from "../src/rendition/index.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/rendition/${name}`, import.meta.url), "utf8");

const FIXTURES: Array<[name: string, kind: PageKind]> = [
  ["notes.md", "md"],
  ["report.html", "html"],
  ["slides.html", "slides"],
  ["slides.html", "html"],
  ["spa.html", "html"],
  ["spa.html", "app"],
  // One per branch of renderPage that the fixtures above do not reach, so that
  // changing that branch (a check's message, a fallback) moves the digest.
  ["untitled.md", "md"], // no_title; a level-1 line inside a ~~~ fence is not a title
  ["rich.md", "md"], // title is the first level-1 heading, not the first heading; nested fences
  ["blank.md", "md"], // empty + no_title
  ["untitled.html", "html"], // no_title; <canvas>; alt="" and no alt; scripts with enough text
  ["h1-title.html", "html"], // title from <h1>; ld+json; generated json-/table- ids; lang- class
  ["scripted.html", "html"], // script_generated; invalid_json_data with a generated id; <svg>
  ["empty.html", "html"], // empty + no_title
  ["diagrams.html", "html"], // every form of a Mermaid diagram, one shown as code, one drawn already
];

/** The sha256 of every fixture's full rendition: title, Markdown, data and checks. */
function renditionDigest(): string {
  const all = FIXTURES.map(([name, kind]) => [name, kind, renderPage(kind, fixture(name))]);
  return createHash("sha256").update(JSON.stringify(all)).digest("hex");
}

// Not a .snap file: `vitest -u` must not be able to update it without a bump.
const stored = JSON.parse(fixture("revisions.json")) as { revisions: Record<string, string> };

describe("RENDITION_REVISION", () => {
  it("is the latest revision on record", () => {
    const latest = Math.max(...Object.keys(stored.revisions).map(Number));
    expect(
      RENDITION_REVISION,
      `add revision ${RENDITION_REVISION} with digest ${renditionDigest()} to fixtures/rendition/revisions.json`,
    ).toBe(latest);
  });

  it("changes whenever the rendition of the fixtures does", () => {
    const digest = renditionDigest();
    // A revision with no entry yet is reported by the test above.
    if (stored.revisions[String(RENDITION_REVISION)] === undefined) return;
    expect(
      digest,
      `renderPage output changed: bump RENDITION_REVISION in src/rendition/index.ts to ${
        RENDITION_REVISION + 1
      } and add it to fixtures/rendition/revisions.json with digest ${digest}`,
    ).toBe(stored.revisions[String(RENDITION_REVISION)]);
  });
});
