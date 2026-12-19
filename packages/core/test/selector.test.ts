import { describe, expect, it } from "vitest";
import { AwikiError } from "../src/errors.js";
import { formatVersion, parseSelector } from "../src/selector.js";

const ID = "pg_7f3k2m9qx0ab";
const VID = "v_0123456789ab";

describe("parseSelector accepts", () => {
  it.each([
    [ID, { kind: "id", id: ID }],
    [`  ${ID}  `, { kind: "id", id: ID }],
    [`${ID}@3`, { kind: "id", id: ID, version: { number: 3 } }],
    [`${ID}@v3`, { kind: "id", id: ID, version: { number: 3 } }],
    [`${ID}@${VID}`, { kind: "id", id: ID, version: { id: VID } }],
    ["awiki://team/q4-report", { kind: "address", space: "team", slug: "q4-report" }],
    [
      "awiki://team/q4-report@2",
      { kind: "address", space: "team", slug: "q4-report", version: { number: 2 } },
    ],
    [
      `https://wiki.example.com/p/${ID}`,
      { kind: "url", origin: "https://wiki.example.com", id: ID },
    ],
    [`http://localhost:7420/p/${ID}/`, { kind: "url", origin: "http://localhost:7420", id: ID }],
    [
      `https://w.example/p/${ID}@4`,
      { kind: "url", origin: "https://w.example", id: ID, version: { number: 4 } },
    ],
    [
      `https://w.example/p/${ID}%40v4?x=1#h`,
      { kind: "url", origin: "https://w.example", id: ID, version: { number: 4 } },
    ],
    [`/p/${ID}`, { kind: "url", origin: null, id: ID }],
    [`/p/${ID}@${VID}`, { kind: "url", origin: null, id: ID, version: { id: VID } }],
    ["report.html", { kind: "file", path: "report.html" }],
    ["notes.MD", { kind: "file", path: "notes.MD" }],
    ["./draft", { kind: "file", path: "./draft" }],
    ["docs/a.md", { kind: "file", path: "docs/a.md" }],
    ["/tmp/out.htm", { kind: "file", path: "/tmp/out.htm" }],
    ["~/x.markdown", { kind: "file", path: "~/x.markdown" }],
  ])("%j", (input, expected) => {
    expect(parseSelector(input)).toEqual(expected);
  });
});

describe("parseSelector rejects", () => {
  it.each([
    "",
    "   ",
    "report",
    "pg_short",
    `${ID}@0`,
    `${ID}@-1`,
    `${ID}@latest`,
    `${ID}@`,
    "awiki://team",
    "awiki://team/a/b",
    "awiki://Team/report",
    "awiki://team/-report",
    "awiki:///report",
    "https://w.example/",
    "https://w.example/p/",
    "https://w.example/p/not-an-id",
    `https://w.example/docs/${ID}`,
    "/p/pg_short",
  ])("%j", (input) => {
    let thrown: unknown;
    try {
      parseSelector(input);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AwikiError);
    expect((thrown as AwikiError).code).toBe("invalid_argument");
    expect((thrown as AwikiError).hint).toContain("pg_");
  });
});

describe("formatVersion", () => {
  it("formats numbers and ids", () => {
    expect(formatVersion({ number: 3 })).toBe("@3");
    expect(formatVersion({ id: VID })).toBe(`@${VID}`);
  });
});
