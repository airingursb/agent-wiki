import { describe, expect, it } from "vitest";
import { chunkMarkdown, MAX_CHUNKS, pageRefs, plainLine } from "../src/index.js";

describe("chunkMarkdown", () => {
  it("splits at headings and keeps their path", () => {
    const md =
      "intro\n\n# Report\n\n## Numbers\n\ntext\n\n### Latency\n\np99 is 4\n\n## Next\n\n- one\n- two\n";
    expect(chunkMarkdown(md)).toEqual([
      { heading: null, title: null, text: "intro" },
      { heading: "Report", title: "Report", text: "" },
      { heading: "Report › Numbers", title: "Numbers", text: "text" },
      { heading: "Report › Numbers › Latency", title: "Latency", text: "p99 is 4" },
      { heading: "Report › Next", title: "Next", text: "one\ntwo" },
    ]);
  });

  it("splits long sections between blocks and overlong blocks at spaces", () => {
    const para = "word ".repeat(200).trim();
    const long = chunkMarkdown(`# T\n\n${Array(5).fill(para).join("\n\n")}`);
    expect(long.length).toBeGreaterThan(2);
    expect(long.every((c) => c.heading === "T" && c.text.length <= 1500)).toBe(true);
    const one = chunkMarkdown("x".repeat(10_000));
    expect(one.map((c) => c.text).join("")).toBe("x".repeat(10_000));
    expect(one.every((c) => c.text.length <= 3000)).toBe(true);
  });

  it("keeps code, and doesn't take # in it for a heading", () => {
    const [c, ...rest] = chunkMarkdown("## Run\n\n```sh\n# not a heading\nls *_x_*\n```\n");
    expect(rest).toEqual([]);
    expect(c?.text).toBe("# not a heading\nls *_x_*");
  });

  it("has no chunks for an empty page, and a limit for a huge one", () => {
    expect(chunkMarkdown("")).toEqual([]);
    expect(chunkMarkdown("# h\n\nx\n\n".repeat(MAX_CHUNKS + 50))).toHaveLength(MAX_CHUNKS);
  });
});

describe("plainLine", () => {
  it.each([
    ["**bold** and _soft_ `code`", "bold and soft code"],
    ["snake_case_name stays", "snake_case_name stays"],
    ["see [the plan](https://x.example/a) ![chart](c.png)", "see the plan chart"],
    ["| p99 | 4\\|5 |", "p99   4|5"],
    ["| --- | :-: |", ""],
    ["> 1. quoted", "quoted"],
    ["- [x] done", "done"],
    ["a \\* b \\_c\\_", "a * b _c_"],
    ["<b>x</b> <!-- slide 2 -->", "x"],
  ])("%s", (md, text) => expect(plainLine(md)).toBe(text));
});

it("finds links to other pages", () => {
  expect(
    pageRefs(
      "[a](https://w.example/p/pg_7f3k2m9qx0ab@3) [b](/p/pg_7f3k2m9qx0ab) [c](awiki://team/q4-report) /p/pg_bad",
    ),
  ).toEqual({ ids: ["pg_7f3k2m9qx0ab"], addresses: ["team/q4-report"] });
});
