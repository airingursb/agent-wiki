import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, useRealServer } from "./helpers/real-server.js";

/** `awiki asset` and inline images at publish (D44), against the real server app. */
useRealServer();

const err = (r: { stderr: string }) => JSON.parse(r.stderr).error;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size = 64) => Buffer.from([...PNG, ...randomBytes(size - 8)]);

describe("awiki asset", () => {
  it("put, ls, get and rm", async () => {
    const c = await cli("alice");
    const bytes = png();
    await writeFile(c.file("chart.png"), bytes);
    const a = await c.j("asset", "put", "chart.png", "--alt", "p99 by week");
    expect(a).toMatchObject({
      url: `/assets/${a.id}`,
      mime: "image/png",
      page_id: null,
      filename: { untrusted: true, text: "chart.png" },
      alt: { untrusted: true, text: "p99 by week" },
    });
    await writeFile(c.file("r.html"), `<h1>R</h1><img src="${a.url}" alt="p99">`);
    const pub = await c.j("publish", "r.html");
    expect(pub.missing_assets).toBeUndefined();

    const mine = await c.j("asset", "ls");
    expect(mine.items.map((x: { id: string }) => x.id)).toContain(a.id);
    const onPage = await c.j("asset", "ls", "--page", "r.html");
    expect(onPage.items).toMatchObject([
      { id: a.id, page_id: pub.page.id, use: { live: true, versions: [1] } },
    ]);

    const got = await c.j("asset", "get", a.url, "--out", "copy.png");
    expect(got.id).toBe(a.id);
    expect(await readFile(c.file("copy.png"))).toEqual(bytes);

    const refused = await c.r("asset", "rm", a.id, "--json");
    expect(refused.code).toBe(6);
    expect(err(refused).details.referenced_by).toEqual([{ page: pub.page.id, version: 1 }]);
    await writeFile(c.file("r.html"), "<h1>R</h1>");
    await c.j("publish", "r.html");
    expect(await c.j("asset", "rm", a.id)).toEqual({ deleted: a.id });
    expect((await c.r("asset", "get", a.id, "--json")).code).toBe(5);
  });

  it("get --from saves what a version uses, named by id, with a manifest", async () => {
    const c = await cli("alice");
    await writeFile(c.file("evil.png"), png());
    const a = await c.j("asset", "put", "evil.png", "--name", "../../etc/passwd");
    const gone = "ast_000000000000";
    await writeFile(c.file("p.html"), `<h1>P</h1><img src="${a.url}"><img src="/assets/${gone}">`);
    const pub = await c.r("publish", "p.html");
    expect(pub.stdout).toContain(`warning: readers won't see ${gone}`);
    await mkdir(c.file("out"));
    const r = await c.j("asset", "get", "--from", "p.html", "--out", "out");
    expect((await readdir(c.file("out"))).sort()).toEqual([`${a.id}.png`, "manifest.json"].sort());
    expect(r).toMatchObject({ version: { number: 1 }, missing: [gone] });
    const manifest = JSON.parse(await readFile(c.file("out/manifest.json"), "utf8"));
    expect(manifest.assets).toMatchObject([{ id: a.id, file: `${a.id}.png` }]);
  });

  it("explains itself", async () => {
    const c = await cli("alice");
    expect(err(await c.r("asset", "--json"))).toMatchObject({ code: "invalid_argument" });
    expect(err(await c.r("asset", "put", "nope.png", "--json"))).toMatchObject({
      code: "not_found",
    });
    expect(err(await c.r("asset", "get", "pg_000000000000", "--json"))).toMatchObject({
      code: "invalid_argument",
    });
  });
});

describe("large inline images at publish", () => {
  const image = png(80 * 1024);
  const uri = `data:image/png;base64,${image.toString("base64")}`;
  const page = (p: string) =>
    `<h1>Report</h1>\n<p>Intro</p>\n<p>${p}</p>\n<img alt="a" src="${uri}">\n<img alt="b" src="${uri}">\n<img src="data:image/png;base64,${png().toString("base64")}">\n`;

  it("become assets in the published page, not in the file", async () => {
    const c = await cli("bob");
    const text = page("one");
    await writeFile(c.file("report.html"), text);
    const plan = await c.j("publish", "report.html", "--dry-run");
    expect(plan.inline_images).toBe(2);
    expect((await c.j("asset", "ls")).items).toEqual([]);

    const v1 = await c.j("publish", "report.html");
    // The same picture twice is one asset; the small one stays.
    expect(v1.extracted_assets).toHaveLength(1);
    const id = v1.extracted_assets[0];
    expect(await readFile(c.file("report.html"), "utf8")).toBe(text);
    await c.j("content", "report.html", "--out", "body.html");
    const body = await readFile(c.file("body.html"), "utf8");
    expect(body.match(new RegExp(`src="/assets/${id}"`, "g"))).toHaveLength(2);
    expect(body).not.toContain(uri);
    expect(body).toContain("data:image/png;base64,");
    await c.j("asset", "get", id, "--out", "x.png");
    expect(await readFile(c.file("x.png"))).toEqual(image);

    // Nothing changed: no new version, no new asset, and pull sees no local edits.
    expect(await c.j("publish", "report.html")).toMatchObject({
      unchanged: true,
      extracted_assets: [id],
    });
    expect((await c.j("asset", "ls")).items).toHaveLength(1);
    expect(await c.j("pull", "report.html")).toMatchObject({ result: "up_to_date" });

    // A local edit is still seen, and merges with someone else's.
    await writeFile(c.file("report.html"), text.replace("Report", "Report 2"));
    expect(await c.j("pull", "report.html")).toMatchObject({ result: "local_changes_only" });
    const other = body.replace("one", "two");
    await writeFile(c.file("other.html"), other);
    await c.j("publish", "other.html", "--page", v1.page.id, "--base", "1");
    expect(await c.j("pull", "report.html")).toMatchObject({ result: "merged" });
    const merged = await readFile(c.file("report.html"), "utf8");
    expect(merged).toContain("<h1>Report 2</h1>\n<p>Intro</p>\n<p>two</p>");
    expect(merged).toContain(uri);
    expect((await c.j("publish", "report.html")).extracted_assets).toEqual([id]);
    // Someone else's change to an unchanged file keeps its images inline too.
    await c.j("pull", "other.html");
    const theirs = (await readFile(c.file("other.html"), "utf8")).replace("two", "three");
    await writeFile(c.file("other.html"), theirs);
    await c.j("publish", "other.html");
    expect(await c.j("pull", "report.html")).toMatchObject({ result: "updated" });
    const pulled = await readFile(c.file("report.html"), "utf8");
    expect(pulled).toBe(merged.replace("two", "three"));
    expect(await c.j("pull", "report.html")).toMatchObject({ result: "up_to_date" });
    expect(await c.j("publish", "report.html")).toMatchObject({ unchanged: true });
  });

  it("stay with --keep-inline-images", async () => {
    const c = await cli("alice");
    await writeFile(c.file("keep.html"), page("keep"));
    const v = await c.j("publish", "keep.html", "--keep-inline-images");
    expect(v.extracted_assets).toBeUndefined();
    expect((await c.r("content", "keep.html")).stdout).toContain(uri);
  });
});
