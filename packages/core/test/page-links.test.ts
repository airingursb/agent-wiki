import { describe, expect, it } from "vitest";
import { linkUrl, MAX_PAGE_LINKS, parsePageLinks } from "../src/index.js";

describe("page links", () => {
  it("normalises URLs and keeps each once, in order", () => {
    expect(
      parsePageLinks([
        { rel: "issue", url: "HTTPS://Example.com:443/a b" },
        { rel: "pr", url: "https://example.com" },
        { rel: "task", url: "https://example.com/a%20b" },
      ]),
    ).toEqual([
      { rel: "task", url: "https://example.com/a%20b" },
      { rel: "pr", url: "https://example.com/" },
    ]);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "/p/x",
    "",
    7,
    null,
    `https://x.example/${"a".repeat(2050)}`,
    "https://user:secret@x.example/",
  ])("refuses %s", (url) => expect(() => linkUrl(url)).toThrow());

  it("refuses bad shapes and too many", () => {
    const url = "https://x.example/";
    for (const bad of [null, {}, ["x"], [{ url }], [{ rel: "Two words", url }], [{ rel: "", url }]])
      expect(() => parsePageLinks(bad)).toThrow();
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ rel: "x", url: url + i }));
    expect(parsePageLinks(many(MAX_PAGE_LINKS))).toHaveLength(MAX_PAGE_LINKS);
    expect(() => parsePageLinks(many(MAX_PAGE_LINKS + 1))).toThrow(/at most 20/);
  });
});
