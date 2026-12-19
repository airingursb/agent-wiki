import { describe, expect, it } from "vitest";
import { DEFAULT_DISPLAY } from "../src/display.js";
import { parseShellInput } from "../src/input.js";

const valid = {
  page: {
    id: "pg_7f3k2m9qx0ab",
    title: "Q4 <b>report</b>",
    address: "awiki://alice/q4",
    visibility: "internal",
  },
  version: {
    id: "v_bbbbbbbbbbbb",
    number: 5,
    created_at: 1_766_000_000_000,
    author: { handle: "alice", display_name: "Alice" },
  },
  content_url: "https://content.example.net/c/abc.def/index.html",
  display: { toc: "on" },
};

describe("parseShellInput", () => {
  it("keeps valid input, titles as given (rendered as text later)", () => {
    expect(parseShellInput(valid)).toEqual({
      ...valid,
      display: { ...DEFAULT_DISPLAY, toc: "on" },
    });
  });

  it.each([
    ["not an object", "x"],
    ["missing page", { ...valid, page: undefined }],
    ["unknown visibility", { ...valid, page: { ...valid.page, visibility: "secret" } }],
    ["version number 0", { ...valid, version: { ...valid.version, number: 0 } }],
    ["javascript: content url", { ...valid, content_url: "javascript:alert(1)" }],
    ["data: content url", { ...valid, content_url: "data:text/html,<script>1</script>" }],
    ["relative content url", { ...valid, content_url: "/c/x/index.html" }],
    ["title not a string", { ...valid, page: { ...valid.page, title: 1 } }],
    ["author missing", { ...valid, version: { ...valid.version, author: null } }],
  ])("rejects %s", (_name, raw) => {
    expect(parseShellInput(raw)).toBeNull();
  });
});
