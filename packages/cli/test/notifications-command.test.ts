import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, clock, useRealServer } from "./helpers/real-server.js";

useRealServer();

describe("awiki notifications", () => {
  it("lists what concerns me and marks it as seen", async () => {
    const a = await cli("alice");
    const b = await cli("bob");
    await writeFile(a.file("p.md"), "# Plan\n");
    const page = (await a.j("publish", "p.md", "--visibility", "internal")).page.id;
    clock.t += 1000;
    const one = await b.j("comment", page, "--body", "Is this final?");
    clock.t += 1000;
    await b.j("comment", page, "--body", "And who signs it?");
    clock.t += 1000;

    const all = await a.j("notifications", "--unread");
    expect(all.unread).toBe(2);
    expect(all.items.map((n: { excerpt: { text: string } }) => n.excerpt.text)).toEqual([
      "And who signs it?",
      "Is this final?",
    ]);
    expect(all.items[1]).toMatchObject({
      kind: "comment",
      unread: true,
      comment: one.comment?.id ?? one.id,
      actor: { handle: "bob" },
      page: { id: page, title: { untrusted: true, text: "Plan" } },
    });
    expect((await a.r("notifications")).stdout).toContain("@bob commented on Plan");

    const first = String(all.items[1].created_at);
    expect(await a.j("notifications", "read", "--up-to", first)).toEqual({ unread: 1 });
    expect((await a.r("notifications", "read")).stdout).toBe("All read.\n");
    expect((await a.r("notifications", "--unread")).stdout).toBe("Nothing new.\n");
    expect((await b.j("notifications")).items).toEqual([]);
  });

  it("refuses what it doesn't know", async () => {
    const a = await cli("alice");
    for (const argv of [["clear"], ["--up-to", "5"], ["read", "--up-to", "soon"], ["--limit", "0"]])
      expect((await a.r("notifications", ...argv, "--json")).code, argv.join(" ")).toBe(2);
  });
});
