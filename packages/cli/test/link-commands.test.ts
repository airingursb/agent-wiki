import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, useRealServer } from "./helpers/real-server.js";

useRealServer();

const ISSUE = "https://github.com/acme/app/issues/12";
const PR = "https://github.com/acme/app/pull/13";
const urls = (out: { links: { rel: string; url: { text: string } }[] }) =>
  out.links.map((l) => `${l.rel}=${l.url.text}`);

describe("page links", () => {
  it("are set by publish --link, kept by the next publish and changed by link", async () => {
    const a = await cli("alice");
    await writeFile(a.file("r.md"), "# One\n");
    const first = await a.j("publish", "r.md", "--link", `issue=${ISSUE}`);
    expect(first.page.links).toEqual([
      { rel: "issue", url: { untrusted: true, source: `${first.page.address} link`, text: ISSUE } },
    ]);
    await writeFile(a.file("r.md"), "# Two\n");
    expect(urls((await a.j("publish", "r.md", "--link", `pr=${PR}`)).page)).toEqual([
      `issue=${ISSUE}`,
      `pr=${PR}`,
    ]);
    await writeFile(a.file("r.md"), "# Three\n");
    expect((await a.j("publish", "r.md")).page.links).toHaveLength(2);
    expect((await a.j("list", "--link", ISSUE)).items.map((p: { id: string }) => p.id)).toEqual([
      first.page.id,
    ]);

    expect(urls(await a.j("link", "r.md"))).toHaveLength(2);
    expect(urls(await a.j("link", "r.md", "--remove", ISSUE, "--add", `task=${PR}`))).toEqual([
      `task=${PR}`,
    ]);
    expect(urls(await a.j("link", "r.md", "--clear"))).toEqual([]);
    expect((await a.r("link", "r.md")).stdout).toBe("No links.\n");
  });

  it("explains a link without a rel", async () => {
    const a = await cli("alice");
    for (const bad of [ISSUE, `=${ISSUE}`, "issue=ftp://x"]) {
      const res = await a.r("link", "pg_7f3k2m9qx0ab", "--add", bad, "--json");
      expect(res.code, bad).toBe(2);
    }
  });
});
