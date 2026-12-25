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
