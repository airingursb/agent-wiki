import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, useRealServer } from "./helpers/real-server.js";

/** share, grant, ungrant, mv, delete and restore (#35) against the real server app. */
useRealServer();

async function published(handle: string, name: string, body = "# Page\n\nbody\n") {
  const c = await cli(handle);
  await writeFile(c.file(name), body);
  const pub = await c.j("publish", name);
  return { ...c, id: pub.page.id as string, slug: pub.page.slug as string };
}

const err = (r: { stderr: string }) => JSON.parse(r.stderr).error;

describe("share", () => {
  it("changes visibility and link editing, and only for managers", async () => {
    const a = await published("alice", "share.md");
    const b = await cli("bob");
    expect((await b.r("get", a.id, "--json")).code).toBe(5);

    const shared = await a.j("share", "./share.md", "--visibility", "internal");
    expect(shared.page).toMatchObject({ id: a.id, visibility: "internal" });
    expect(shared.page.title).toMatchObject({ untrusted: true, text: "Page" });
    expect((await b.j("get", a.id)).page.id).toBe(a.id);

    // Bob can read, but sharing needs manage.
    const denied = await b.r("share", a.id, "--visibility", "public", "--json");
    expect(denied.code).toBe(4);
    expect(err(denied)).toMatchObject({ code: "forbidden", details: { need: "manage" } });

    const linked = await a.j("share", a.id, "--link", "edit");
    expect(linked.page.link_edit).toBe(true);
    expect((await a.j("share", a.id, "--link", "read")).page.link_edit).toBe(false);
  });

  it("--password alone makes a password page that get --password opens", async () => {
    const a = await published("alice", "pw.md", "# Locked\n\nsecret\n");
    const b = await cli("bob");
    expect((await a.j("share", a.id, "--password", "open sesame")).page.visibility).toBe(
      "password",
    );
    expect((await b.r("read", a.id)).code).toBe(4);
    await b.j("get", a.id, "--password", "open sesame");
    expect((await b.j("read", a.id)).markdown.text).toContain("secret");
  });

  it("rejects bad flag combinations before calling the server", async () => {
    const a = await published("alice", "flags.md");
    for (const argv of [
      ["share", a.id],
      ["share", a.id, "--visibility", "everyone"],
      ["share", a.id, "--link", "write"],
      ["share", a.id, "--visibility", "public", "--password", "open sesame"],
    ]) {
      const r = await a.r(...argv, "--json");
      expect(r.code, argv.join(" ")).toBe(2);
      expect(err(r).code).toBe("invalid_argument");
    }
  });
});

describe("grant and ungrant", () => {
  it("gives and removes one person's access", async () => {
    const a = await published("alice", "grant.md");
    const b = await cli("bob");
    const g = await a.j("grant", "./grant.md", "@bob", "--scope", "edit");
    expect(g).toMatchObject({ page: a.id, grant: { scope: "edit", user: { handle: "bob" } } });
    expect((await b.j("get", a.id)).page.id).toBe(a.id);

    expect(await a.j("ungrant", a.id, "bob")).toMatchObject({ removed: true });
    expect((await b.r("get", a.id)).code).toBe(5);
    // Removing a grant that isn't there succeeds too.
    expect((await a.r("ungrant", a.id, "bob")).code).toBe(0);
  });

  it("needs --scope and a known user", async () => {
    const a = await published("alice", "grant2.md");
    expect((await a.r("grant", a.id, "bob")).code).toBe(2);
    expect((await a.r("grant", a.id, "--scope", "edit")).code).toBe(2);
    const missing = await a.r("grant", a.id, "nobody", "--scope", "read", "--json");
    expect(missing.code).toBe(5);
    expect(err(missing).code).toBe("not_found");
  });
});

describe("mv", () => {
  it("renames a page and keeps the old address working", async () => {
    const a = await published("alice", "old.md");
    const moved = await a.j("mv", "./old.md", "--slug", "new-name");
    expect(moved.page).toMatchObject({
      id: a.id,
      slug: "new-name",
      address: "awiki://alice/new-name",
    });
    expect(await a.j("resolve", `awiki://alice/${a.slug}`)).toMatchObject({
      page: { id: a.id },
      via_alias: true,
    });
    // The binding is by page id, so the file still publishes to the same page.
    await writeFile(a.file("old.md"), "# Page\n\nedited\n");
    expect((await a.j("publish", "old.md")).page.id).toBe(a.id);
    expect((await a.r("mv", a.id)).code).toBe(2);
    expect(err(await a.r("mv", a.id, "--space", "nowhere", "--json")).code).toBe("not_found");
  });
});

describe("delete and restore", () => {
  it("needs --yes, then trashes the page until restore", async () => {
    const a = await published("alice", "trash.md");
    const noYes = await a.r("delete", a.id, "--json");
    expect(noYes.code).toBe(2);
    expect(err(noYes).next).toEqual([`awiki delete ${a.id} --yes`]);
    expect((await a.j("get", a.id)).page.id).toBe(a.id);

    const del = await a.j("delete", "./trash.md", "--yes");
    expect(del).toMatchObject({ page: { id: a.id }, next: [`awiki restore ${a.id}`] });
    expect(del.purge_at - del.deleted_at).toBe(30 * 24 * 60 * 60 * 1000);

    const gone = await a.r("get", a.id, "--json");
    expect(gone.code).toBe(5);
    expect(err(gone)).toMatchObject({ code: "gone", next: [`awiki restore ${a.id}`] });

    expect((await a.j("restore", a.id)).page).toMatchObject({ id: a.id, deleted_at: null });
    expect((await a.j("get", a.id)).page.id).toBe(a.id);
  });

  it("refuses people without manage access", async () => {
    const a = await published("alice", "keep.md");
    await a.j("grant", a.id, "bob", "--scope", "edit");
    const b = await cli("bob");
    const r = await b.r("delete", a.id, "--yes", "--json");
    expect(r.code).toBe(4);
    expect(err(r).details.need).toBe("manage");
  });
});
