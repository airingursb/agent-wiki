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
      page: { ...valid.page, links: [] },
      version: { ...valid.version, kind: "html" },
      display: { ...DEFAULT_DISPLAY, toc: "on" },
      share: null,
      viewer: { me: null, can_comment: false, can_edit: false, can_manage: false },
      local: null,
    });
  });

  it("reads the kind of the version, and takes an unknown one as HTML", () => {
    const kind = (k: unknown) =>
      parseShellInput({ ...valid, version: { ...valid.version, kind: k } })?.version.kind;
    expect(["slides", "app", "md", "pdf", 1].map(kind)).toEqual([
      "slides",
      "app",
      "md",
      "html",
      "html",
    ]);
  });

  it("keeps http(s) links only", () => {
    const ok = { rel: "issue", url: "https://x.example/1" };
    const links = [ok, { rel: "x", url: "javascript:alert(1)" }, null, { rel: 1, url: ok.url }];
    const parsed = parseShellInput({ ...valid, page: { ...valid.page, links } });
    expect(parsed?.page.links).toEqual([ok]);
  });

  it("reads the viewer block strictly: only `true` grants anything", () => {
    const me = { handle: "bob", display_name: "Bob" };
    expect(
      parseShellInput({
        ...valid,
        viewer: { me, can_comment: true, can_edit: "yes", can_manage: 1 },
      })?.viewer,
    ).toEqual({ me, can_comment: true, can_edit: false, can_manage: false });
    expect(parseShellInput({ ...valid, viewer: { me: { handle: 3 } } })?.viewer.me).toBeNull();
  });

  it("keeps the share block only when it is well formed", () => {
    const owner = { handle: "alice", display_name: "Alice" };
    expect(parseShellInput({ ...valid, share: { link_edit: true, owner } })?.share).toEqual({
      link_edit: true,
      requests: 0,
      owner,
    });
    const waiting = (requests: unknown) =>
      parseShellInput({ ...valid, share: { link_edit: true, requests, owner } })?.share?.requests;
    expect([3, -1, 1.5, "3"].map(waiting)).toEqual([3, 0, 0, 0]);
    for (const share of [
      null,
      "yes",
      { link_edit: "true", owner },
      { link_edit: false },
      { link_edit: false, owner: { handle: 1, display_name: "A" } },
      { link_edit: false, owner: { handle: "x".repeat(65), display_name: "A" } },
    ]) {
      expect(parseShellInput({ ...valid, share })?.share).toBeNull();
    }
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
