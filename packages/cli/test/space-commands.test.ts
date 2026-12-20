import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, useRealServer } from "./helpers/real-server.js";

/** `awiki space` against the real server (D26, D35). */
useRealServer();

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe("space commands against the real server", () => {
  it("creates a space, changes its settings and picture, and manages members", async () => {
    const a = await cli("alice");
    const b = await cli("bob");
    const made = await a.j(
      "space",
      "create",
      "eng",
      "--title",
      "Engineering",
      "--default-visibility",
      "internal",
    );
    expect(made).toMatchObject({
      name: "eng",
      kind: "team",
      my_role: "admin",
      default_visibility: "internal",
    });
    expect(made.title).toEqual({ untrusted: true, source: "space eng title", text: "Engineering" });

    const ls = await a.j("space", "ls");
    expect(ls.items.map((s: { name: string }) => s.name)).toEqual(["alice", "eng"]);
    expect((await a.r("space", "ls")).stdout).toContain("<untrusted-content");

    // Bob can't see it yet: not found (exit 5).
    expect((await b.r("space", "show", "eng", "--json")).code).toBe(5);
    const added = await a.j("space", "members", "eng", "--add", "bob", "--role", "viewer");
    expect(added).toMatchObject({ user: { handle: "bob" }, role: "viewer" });
    expect((await b.j("space", "show", "eng")).my_role).toBe("viewer");
    // Bob sees it but isn't its admin: forbidden.
    const denied = await b.r("space", "set", "eng", "--title", "Bob's", "--json");
    expect(denied.code).not.toBe(0);
    expect(JSON.parse(denied.stderr).error.code).toBe("forbidden");

    await writeFile(a.file("eng.png"), PNG);
    const set = await a.j("space", "set", "eng", "--title", "Eng team", "--avatar", "eng.png");
    expect(set.title.text).toBe("Eng team");
    expect(set.avatar_url).toMatch(/^\/api\/v1\/spaces\/eng\/avatar\?v=/);
    expect((await a.j("space", "set", "eng", "--no-avatar")).avatar_url).toBeNull();
    await writeFile(a.file("eng.svg"), "<svg/>");
    expect((await a.r("space", "set", "eng", "--avatar", "eng.svg", "--json")).code).not.toBe(0);
    expect((await a.r("space", "set", "eng", "--json")).code).toBe(2);

    const members = await a.j("space", "members", "eng");
    expect(
      members.items.map(
        (m: { user: { handle: string }; role: string }) => `${m.user.handle}:${m.role}`,
      ),
    ).toEqual(["alice:admin", "bob:viewer"]);
    expect(members.items[0].user.display_name).toMatchObject({ untrusted: true });
    const last = await a.r("space", "members", "eng", "--remove", "alice", "--json");
    expect(JSON.parse(last.stderr).error.details.reason).toBe("last_admin");
    expect(await a.j("space", "members", "eng", "--remove", "bob")).toEqual({
      removed: "bob",
      space: "eng",
    });

    // A personal space: only the default visibility changes here.
    expect(
      (await a.j("space", "set", "alice", "--default-visibility", "internal")).default_visibility,
    ).toBe("internal");
    const title = await a.r("space", "set", "alice", "--title", "x", "--json");
    expect(JSON.parse(title.stderr).error.details.reason).toBe("personal");
  });

  it("has help an agent can copy from", async () => {
    const a = await cli("alice");
    const help = await a.r("space", "--help");
    expect(help.stdout).toContain("awiki space members <name> [--add <user>");
    expect(help.stdout).toContain("last_admin");
  });
});
