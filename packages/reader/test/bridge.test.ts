// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { collectHeadings, findHeading, HEADING_ATTR, slugify } from "../src/bridge/headings.js";
import { parseBridgeMessage } from "../src/protocol.js";

const FIXTURE = readFileSync(join(import.meta.dirname, "fixtures", "page.html"), "utf8");

describe("slugify", () => {
  it.each([
    ["Q4 Latency Report", "q4-latency-report"],
    ["  P99 / by region! ", "p99-by-region"],
    ["延迟 分析", "延迟-分析"],
    ["!!!", "section"],
    ["", "section"],
  ])("%j → %j", (text, slug) => {
    expect(slugify(text)).toBe(slug);
  });
});

describe("collectHeadings on a fixture page", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = FIXTURE.replace(
      /^<!doctype html>\s*<html>|<\/html>\s*$/gi,
      "",
    );
  });

  it("reports every heading in order with unique, shell-valid keys", () => {
    const hs = collectHeadings(document);
    expect(hs.map((x) => [x.level, x.text])).toEqual([
      [1, "Q4 Latency Report"],
      [2, "Numbers"],
      [3, "P99 by region"],
      [2, "Numbers"],
      [2, "Bad id"],
      [2, "Duplicate author id"],
      [3, "Whitespace everywhere"],
      [2, "延迟 分析"],
      [4, ""],
    ]);
    const ids = hs.map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The shell would accept the whole list.
    expect(parseBridgeMessage({ awiki: 1, type: "headings", items: hs })).not.toBeNull();
  });

  it("keeps author ids, slugs headings without one, and never renames an author id", () => {
    const hs = collectHeadings(document);
    expect(hs[0]?.id).toBe("q4-latency-report");
    expect(hs[1]?.id).toBe("numbers");
    expect(hs[3]?.id).toBe("numbers-2"); // second "Numbers" heading, no author id
    const badId = document.querySelectorAll("h2")[2];
    expect(badId?.id).toBe("has space"); // kept for author CSS/links
    expect(badId?.getAttribute(HEADING_ATTR)).toBe(hs[4]?.id);
    const dupId = document.querySelectorAll("h2")[3];
    expect(dupId?.id).toBe("numbers");
    expect(dupId?.getAttribute(HEADING_ATTR)).toBe(hs[5]?.id);
  });

  it("is stable when run again", () => {
    const first = collectHeadings(document).map((x) => x.id);
    expect(collectHeadings(document).map((x) => x.id)).toEqual(first);
  });

  it("finds headings by key for scroll-to", () => {
    const hs = collectHeadings(document);
    for (const x of hs)
      expect(findHeading(document, x.id)?.textContent?.replace(/\s+/g, " ").trim()).toBe(x.text);
    expect(findHeading(document, "nope")).toBeNull();
  });

  it("caps the number of headings", () => {
    document.body.innerHTML = Array.from({ length: 700 }, (_, i) => `<h2>H ${i}</h2>`).join("");
    expect(collectHeadings(document)).toHaveLength(500);
  });
});
