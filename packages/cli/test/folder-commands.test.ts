import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { splitPath } from "../src/commands/folder.js";
import { cli, useRealServer } from "./helpers/real-server.js";

useRealServer();

describe("folder commands against the real server (D31)", () => {
  it("mkdir -p, ls, add, publish --folder, remove, mv and rm", async () => {
    const c = await cli("alice");
    const made = await c.j("folder", "mkdir", "Reports/Q4 2026");
    expect(made.created).toEqual(["Reports", "Reports/Q4 2026"]);
    expect(made.folder).toMatchObject({ path: { text: "Reports/Q4 2026" }, depth: 2 });
    expect((await c.j("folder", "mkdir", "reports/q4 2026")).created).toEqual([]);

    await writeFile(c.file("a.html"), "<h1>Summary</h1>");
    const a = await c.j("publish", "a.html");
    await writeFile(c.file("b.md"), "# Plan\n");
    const b = await c.j("publish", "b.md", "--folder", "Reports/Q4 2026");

    const added = await c.j("folder", "add", "Reports/Q4 2026", "a.html");
    expect(added.added).toEqual([a.page.id]);
    const ls = await c.j("folder", "ls", "Reports/Q4 2026");
    expect(ls.items.map((p: { id: string }) => p.id).sort()).toEqual([a.page.id, b.page.id].sort());
    const top = await c.j("folder", "ls");
    expect(top.items.map((f: { path: { text: string } }) => f.path.text)).toEqual([
      "Reports",
      "Reports/Q4 2026",
    ]);
    const human = await c.r("folder", "ls");
    expect(human.stdout).toContain("Reports/\n  Q4 2026/\n");

    expect((await c.j("folder", "remove", "Reports/Q4 2026", a.page.id)).removed).toEqual([
      a.page.id,
    ]);
    const moved = await c.j("folder", "mv", "Reports/Q4 2026", "Archive");
    expect(moved).toMatchObject({ path: { text: "Archive" }, depth: 1 });

    // Not empty: no terminal here, so it needs --yes.
    const refused = await c.r("folder", "rm", "Archive", "--json");
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stderr).error.next).toEqual(['awiki folder rm "Archive" --yes']);
    expect(await c.j("folder", "rm", "Archive", "--yes")).toMatchObject({ deleted: "Archive" });
    expect(await c.j("folder", "rm", "Reports")).toMatchObject({ deleted: "Reports" });
    // The page outlived its folder.
    expect((await c.j("get", b.page.id)).page.id).toBe(b.page.id);
  });

  it("fails clearly on unknown folders and other people's spaces", async () => {
    const c = await cli("bob");
    const missing = await c.r("folder", "ls", "Nope", "--json");
    expect(missing.code).toBe(5);
    expect(JSON.parse(missing.stderr).error.next[0]).toContain("awiki folder mkdir");
    const other = await c.r("folder", "ls", "--space", "alice", "--json");
    expect(other.code).toBe(5);
    await writeFile(c.file("x.html"), "<h1>X</h1>");
    const bad = await c.r("publish", "x.html", "--folder", "Nope", "--json");
    expect(bad.code).toBe(5);
    expect((await c.j("list", "--owner", "me")).items).toEqual([]);
  });

  it("splits paths", () => {
    expect(splitPath(" a // b /")).toEqual(["a", "b"]);
    expect(() => splitPath("/")).toThrow(/folder path/);
    expect(() => splitPath("a/b/c/d")).toThrow(/3 levels/);
  });
});
