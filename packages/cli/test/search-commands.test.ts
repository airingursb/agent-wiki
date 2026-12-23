import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, indexed, useRealServer } from "./helpers/real-server.js";

useRealServer();

describe("awiki search", () => {
  it("finds a page and the section to read next", async () => {
    const a = await cli("alice");
    await writeFile(
      a.file("r.md"),
      "# Q4 report\n\n## Latency\n\nThe p99 fell to 40 ms.\n\n## 结论\n\n接口延迟下降。\n",
    );
    const { page } = await a.j("publish", "r.md");
    await indexed();
    const hit = (await a.j("search", "p99", "fell")).body.items[0];
    expect(hit.page.id).toBe(page.id);
    expect(hit.heading).toEqual({
      untrusted: true,
      source: `${page.address}@1 heading`,
      text: "Q4 report › Latency",
    });
    expect(hit.snippet.text).toBe("The p99 fell to 40 ms.");
    expect(hit.snippet.highlights).toEqual([
      [4, 7],
      [8, 12],
    ]);
    const section = hit.heading.text.split(" › ").pop();
    expect((await a.j("read", page.id, "--section", section)).markdown.text).toContain("40 ms");
    expect((await a.j("search", "延迟")).body.items[0].heading.text).toBe("Q4 report › 结论");
    expect((await a.j("search", "q4 rep")).title.items[0].page.id).toBe(page.id);
  });

  it("filters by folder path, and keeps other people's private pages out", async () => {
    const a = await cli("alice");
    const b = await cli("bob");
    await writeFile(a.file("x.md"), "# X\n\nwobbegong\n");
    await writeFile(a.file("y.md"), "# Y\n\nwobbegong\n");
    await a.j("folder", "mkdir", "Reports/Q4");
    const x = await a.j("publish", "x.md", "--folder", "Reports/Q4");
    await a.j("publish", "y.md");
    await indexed();
    const found = await a.j("search", "wobbegong", "--folder", "Reports");
    expect(found.body.items.map((h: { page: { id: string } }) => h.page.id)).toEqual([x.page.id]);
    expect((await a.j("search", "wobbegong", "--limit", "1")).body.more).toBe(true);
    const theirs = await b.r("search", "wobbegong");
    expect(theirs).toMatchObject({ code: 0, stdout: "No pages match.\n" });
  });

  it("asks for a query and a sane limit", async () => {
    const a = await cli("alice");
    expect((await a.r("search", "--json")).code).toBe(2);
    expect((await a.r("search", "x", "--limit", "51", "--json")).code).toBe(2);
    expect((await a.r("search", "x", "--mine", "--owner", "bob", "--json")).code).toBe(2);
    expect((await a.r("search", "x", "--folder", "Nope", "--json")).code).toBe(5);
  });
});

it("awiki related says why", async () => {
  const a = await cli("alice");
  await writeFile(a.file("one.md"), "# One\n");
  const one = await a.j("publish", "one.md");
  await writeFile(a.file("two.md"), `# Two\n\nSee [one](${one.page.url}).\n`);
  const two = await a.j("publish", "two.md");
  await indexed();
  const [first] = (await a.j("related", "one.md")).items;
  expect(first.page.id).toBe(two.page.id);
  expect(first.reasons[0]).toMatchObject({ type: "linked_from", detail: { text: "Two" } });
  expect((await a.r("related", "two.md")).stdout).toContain("links to: One");
});
