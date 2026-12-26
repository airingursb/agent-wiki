import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, useRealServer } from "./helpers/real-server.js";

/** `awiki publish <dir> --app` (§14.4, D45), against the real server app. */
useRealServer();

const err = (r: { stderr: string }) => JSON.parse(r.stderr).error;
type Cli = Awaited<ReturnType<typeof cli>>;

async function write(c: Cli, dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(c.file(`${dir}/${path}`)), { recursive: true });
    await writeFile(c.file(`${dir}/${path}`), text);
  }
}
const build = (tag: string) => ({
  "index.html": `<title>Explorer</title><script type="module" crossorigin src="./assets/app.js"></script>`,
  "assets/app.js": `console.log("${tag}")`,
  "assets/app.css": "body{}",
  ".DS_Store": "junk",
});

describe("awiki publish --app", () => {
  it("creates an app page, then uploads only what changed", async () => {
    const c = await cli("alice");
    await write(c, "dist", build("one"));
    const plan = await c.j("publish", "dist", "--app", "--dry-run");
    expect(plan).toMatchObject({
      action: "create",
      kind: "app",
      app: { entry: "index.html", spa: false, files: 3 },
    });
    const one = await c.j("publish", "dist", "--app", "--spa");
    expect(one).toMatchObject({
      page: { kind: "app" },
      version: { number: 1 },
      app: { files: 3, uploaded: 3 },
      warnings: [],
    });
    const manifest = await c.r("content", "./dist", "--out", "m.json");
    expect(manifest.code).toBe(0);

    await write(c, "dist", build("two"));
    // Bound now: --app isn't needed, and it still is a single-page app.
    const again = await c.r("publish", "dist", "--note", "two");
    expect(again.stdout).toMatch(/^published v2 .*\n3 files, 1 uploaded$/m);
    expect((await c.j("publish", "dist", "--dry-run")).unchanged_locally).toBe(true);
    expect(await c.j("publish", "dist")).toMatchObject({ unchanged: true, app: { uploaded: 0 } });
    expect((await c.j("publish", "dist", "--dry-run")).app.spa).toBe(true);
  });

  it("warns about addresses from the root", async () => {
    const c = await cli("alice");
    await write(c, "dist", {
      "index.html": `<script type="module" src="/assets/app.js"></script>`,
      "assets/app.js": "1",
    });
    const r = await c.r("publish", "dist", "--app");
    expect(r.stdout).toContain("vite build --base=./");
  });

  it("refuses what isn't a build", async () => {
    const c = await cli("alice");
    await write(c, "dist", build("x"));
    const fail = async (...args: string[]) => {
      const r = await c.r("publish", ...args, "--json");
      expect(r.code).toBe(2);
      return err(r).details;
    };
    const plain = await c.r("publish", "dist", "--json");
    expect(err(plain)).toMatchObject({
      details: { reason: "directory" },
      next: ["awiki publish dist --app"],
    });
    expect(await fail("dist", "--app", "--entry", "app.html")).toMatchObject({ reason: "entry" });
    expect(await fail("dist/index.html", "--app")).toMatchObject({ field: "app" });
    expect(await fail("dist/index.html", "--spa")).toMatchObject({ field: "spa" });
    expect(await fail("dist", "--app", "--kind", "html")).toMatchObject({ field: "kind" });
    expect((await c.r("publish", "nowhere", "--app")).code).toBe(5);

    await writeFile(c.file("secret.txt"), "secret");
    await symlink(c.file("secret.txt"), c.file("dist/assets/link.txt"));
    expect(await fail("dist", "--app")).toMatchObject({ reason: "link" });
    await rm(c.file("dist/assets/link.txt"));
    await rename(c.file("dist/assets"), c.file("dist/node_modules"));
    expect(await fail("dist", "--app")).toMatchObject({ reason: "source_directory" });
  });

  it("doesn't overwrite another build, and can't be pulled", async () => {
    const c = await cli("alice");
    await write(c, "dist", build("one"));
    const { page } = await c.j("publish", "dist", "--app");
    await write(c, "other", build("two"));
    await c.j("publish", "other", "--app", "--page", page.id, "--base", "1");
    await write(c, "dist", build("three"));
    const late = await c.r("publish", "dist", "--json");
    expect(late.code).toBe(6);
    expect(err(late).next).toContain(`awiki versions ${page.id}`);
    expect((await c.j("versions", "./dist")).items).toHaveLength(2);
    const pull = await c.r("pull", "./dist", "--json");
    expect(pull.code).toBe(2);
    expect(err(pull).details.reason).toBe("app");
    expect((await c.j("publish", "dist", "--base", "2")).version.number).toBe(3);
  });
});
