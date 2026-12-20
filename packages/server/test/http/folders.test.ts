import { describe, expect, it } from "vitest";
import { putMember, transaction } from "../../src/index.js";
import { makeTeam } from "../store/fixtures.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

for (const engine of ENGINES) {
  describe(`folders on ${engine.name} (D31)`, () => {
    const a = useApp(engine);

    async function signedIn(role: "admin" | "member" = "member") {
      const u = await a.user({ role });
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown) =>
        a.call(method, path, { cookie, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
      return { ...u, cookie, as };
    }
    async function mkdir(
      who: Awaited<ReturnType<typeof signedIn>>,
      space: string,
      name: string,
      parent_id: string | null = null,
    ) {
      const res = await who.as("POST", `/api/v1/spaces/${space}/folders`, { name, parent_id });
      expect(res.status, res.text).toBe(201);
      return res.json as { id: string; path: string; depth: number };
    }
    async function publish(who: Awaited<ReturnType<typeof signedIn>>, title: string, extra = {}) {
      const res = await who.as("POST", "/api/v1/pages", {
        content: `<h1>${title}</h1>`,
        title,
        ...extra,
      });
      return res;
    }

    it("creates nested folders up to 3 levels and lists them in tree order", async () => {
      const u = await signedIn();
      const reports = await mkdir(u, u.handle, "Reports");
      const q4 = await mkdir(u, u.handle, "Q4 2026", reports.id);
      const deep = await mkdir(u, u.handle, "Drafts", q4.id);
      expect(deep).toMatchObject({ path: "Reports/Q4 2026/Drafts", depth: 3 });
      await mkdir(u, u.handle, "Archive");

      const four = await u.as("POST", `/api/v1/spaces/${u.handle}/folders`, {
        name: "Four",
        parent_id: deep.id,
      });
      expect(four.status).toBe(400);
      expect(four.json.error.details.reason).toBe("too_deep");
      const taken = await u.as("POST", `/api/v1/spaces/${u.handle}/folders`, { name: "reports" });
      expect(taken.status).toBe(409);
      expect(taken.json.error.details.reason).toBe("folder_name_taken");
      const slash = await u.as("POST", `/api/v1/spaces/${u.handle}/folders`, { name: "a/b" });
      expect(slash.status).toBe(400);

      const list = await u.as("GET", `/api/v1/spaces/${u.handle}/folders`);
      expect(list.json.items.map((f: { path: string }) => f.path)).toEqual([
        "Archive",
        "Reports",
        "Reports/Q4 2026",
        "Reports/Q4 2026/Drafts",
      ]);
      expect(list.json.items[0]).toMatchObject({
        space: { name: u.handle },
        created_by: { handle: u.handle },
        parent_id: null,
      });
      const paged = await u.as("GET", `/api/v1/spaces/${u.handle}/folders?limit=3`);
      expect(paged.json.items).toHaveLength(3);
      const next = await u.as(
        "GET",
        `/api/v1/spaces/${u.handle}/folders?limit=3&cursor=${paged.json.next_cursor}`,
      );
      expect(next.json.items.map((f: { name: string }) => f.name)).toEqual(["Drafts"]);
    });

    it("hides a personal space's folders from others, but not from admins", async () => {
      const u = await signedIn();
      await mkdir(u, u.handle, "Mine");
      const other = await signedIn();
      expect((await other.as("GET", `/api/v1/spaces/${u.handle}/folders`)).status).toBe(404);
      expect(
        (await other.as("POST", `/api/v1/spaces/${u.handle}/folders`, { name: "x" })).status,
      ).toBe(404);
      const admin = await signedIn("admin");
      const seen = await admin.as("GET", `/api/v1/spaces/${u.handle}/folders`);
      expect(seen.json.items).toHaveLength(1);
      // Seeing is not changing: admins don't own other people's personal spaces.
      expect(
        (await admin.as("POST", `/api/v1/spaces/${u.handle}/folders`, { name: "x" })).status,
      ).toBe(403);
      expect((await a.call("GET", `/api/v1/spaces/${u.handle}/folders`)).status).toBe(401);
    });

    it("lists only readable pages in a folder, and only to those who can see it", async () => {
      const u = await signedIn();
      const f = await mkdir(u, u.handle, "Reading");
      const mine = (await publish(u, "Mine")).json.page;
      const other = await signedIn();
      const theirs = (await publish(other, "Theirs")).json.page; // private by default
      const shared = (await publish(other, "Shared", { visibility: "internal" })).json.page;

      expect((await u.as("PUT", `/api/v1/folders/${f.id}/pages/${mine.id}`)).status).toBe(204);
      expect((await u.as("PUT", `/api/v1/folders/${f.id}/pages/${mine.id}`)).status).toBe(204);
      expect((await u.as("PUT", `/api/v1/folders/${f.id}/pages/${shared.id}`)).status).toBe(204);
      const hidden = await u.as("PUT", `/api/v1/folders/${f.id}/pages/${theirs.id}`);
      expect(hidden.status).toBe(404);

      const listed = await u.as("GET", `/api/v1/pages?folder=${f.id}`);
      expect(listed.json.items.map((p: { title: string }) => p.title).sort()).toEqual([
        "Mine",
        "Shared",
      ]);
      // Someone who can't see the folder gets nothing, not an error.
      expect((await other.as("GET", `/api/v1/pages?folder=${f.id}`)).json.items).toEqual([]);
      // The other user makes "Shared" private again: it drops out of u's folder listing.
      await other.as("PATCH", `/api/v1/pages/${shared.id}`, { visibility: "private" });
      const after = await u.as("GET", `/api/v1/pages?folder=${f.id}`);
      expect(after.json.items.map((p: { title: string }) => p.title)).toEqual(["Mine"]);

      expect((await u.as("DELETE", `/api/v1/folders/${f.id}/pages/${mine.id}`)).status).toBe(204);
      expect((await u.as("DELETE", `/api/v1/folders/${f.id}/pages/${mine.id}`)).status).toBe(204);
      expect((await u.as("GET", `/api/v1/pages?folder=${f.id}`)).json.items).toEqual([]);
      expect((await u.as("GET", "/api/v1/pages?folder=nope")).status).toBe(400);
    });

    it("renames and moves folders, refusing cycles and nesting too deep", async () => {
      const u = await signedIn();
      const a1 = await mkdir(u, u.handle, "A");
      const b = await mkdir(u, u.handle, "B", a1.id);
      const c = await mkdir(u, u.handle, "C");
      const d = await mkdir(u, u.handle, "D", c.id);

      const cycle = await u.as("PATCH", `/api/v1/folders/${a1.id}`, { parent_id: b.id });
      expect(cycle.json.error.details.reason).toBe("cycle");
      const deep = await u.as("PATCH", `/api/v1/folders/${a1.id}`, { parent_id: d.id });
      expect(deep.json.error.details.reason).toBe("too_deep");

      const moved = await u.as("PATCH", `/api/v1/folders/${a1.id}`, { parent_id: c.id });
      expect(moved.status, moved.text).toBe(200);
      expect(moved.json).toMatchObject({ path: "C/A", depth: 2, parent_id: c.id });
      const list = await u.as("GET", `/api/v1/spaces/${u.handle}/folders`);
      expect(
        list.json.items.map((f: { path: string; depth: number }) => `${f.path}:${f.depth}`),
      ).toEqual(["C:1", "C/A:2", "C/A/B:3", "C/D:2"]);

      const clash = await u.as("PATCH", `/api/v1/folders/${a1.id}`, { name: "d" });
      expect(clash.json.error.details.reason).toBe("folder_name_taken");
      const renamed = await u.as("PATCH", `/api/v1/folders/${a1.id}`, {
        name: "Alpha",
        parent_id: null,
      });
      expect(renamed.json).toMatchObject({ path: "Alpha", depth: 1 });
      expect((await u.as("PATCH", `/api/v1/folders/${a1.id}`, {})).status).toBe(400);
    });

    it("deletes a folder with its subfolders and listings, never the pages", async () => {
      const u = await signedIn();
      const top = await mkdir(u, u.handle, "Top");
      const sub = await mkdir(u, u.handle, "Sub", top.id);
      const page = (await publish(u, "Kept")).json.page;
      await u.as("PUT", `/api/v1/folders/${sub.id}/pages/${page.id}`);
      expect((await u.as("DELETE", `/api/v1/folders/${top.id}`)).status).toBe(204);
      expect((await u.as("GET", `/api/v1/spaces/${u.handle}/folders`)).json.items).toEqual([]);
      expect((await u.as("GET", `/api/v1/pages/${page.id}`)).status).toBe(200);
      expect((await u.as("DELETE", `/api/v1/folders/${top.id}`)).status).toBe(404);
    });

    it("publishes straight into a folder, or not at all if the folder is wrong", async () => {
      const u = await signedIn();
      const f = await mkdir(u, u.handle, "Inbox");
      const res = await publish(u, "Filed", { folder: f.id });
      expect(res.status, res.text).toBe(201);
      const listed = await u.as("GET", `/api/v1/pages?folder=${f.id}`);
      expect(listed.json.items.map((p: { id: string }) => p.id)).toEqual([res.json.page.id]);

      const other = await signedIn();
      const theirs = await mkdir(other, other.handle, "Theirs");
      const bad = await publish(u, "Lost", { folder: theirs.id });
      expect(bad.status).toBe(404);
      const all = await u.as("GET", "/api/v1/pages?owner=me");
      expect(all.json.items.map((p: { title: string }) => p.title)).not.toContain("Lost");
    });

    it("follows space roles in team spaces and token scopes", async () => {
      const owner = await signedIn();
      const editor = await signedIn();
      const viewer = await signedIn();
      const team = await makeTeam(a.db(), a.clock, owner.user.id);
      await transaction(a.db(), async (ctx) => {
        await putMember(ctx, team, {
          userId: editor.user.id,
          role: "editor",
          addedBy: owner.user.id,
        });
        await putMember(ctx, team, {
          userId: viewer.user.id,
          role: "viewer",
          addedBy: owner.user.id,
        });
      });
      const f = await mkdir(editor, team.name, "Specs");
      expect(
        (await viewer.as("GET", `/api/v1/spaces/${team.name}/folders`)).json.items,
      ).toHaveLength(1);
      const no = await viewer.as("POST", `/api/v1/spaces/${team.name}/folders`, { name: "x" });
      expect(no.status).toBe(403);
      expect((await viewer.as("DELETE", `/api/v1/folders/${f.id}`)).status).toBe(403);

      const ro = await a.token(editor.cookie, { name: "ro", scopes: ["read"] });
      const viaToken = await a.call("POST", `/api/v1/spaces/${team.name}/folders`, {
        body: { name: "y" },
        token: ro.secret,
      });
      expect(viaToken.status).toBe(403);
      expect(viaToken.json.error.details).toEqual({ need: "write", reason: "scope" });
    });
  });
}
