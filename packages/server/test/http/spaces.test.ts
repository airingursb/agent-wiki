/** Spaces: create, list, settings, members and pictures (§12.3, D26, D35). */
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');

for (const engine of ENGINES) {
  describe(`spaces on ${engine.name}`, () => {
    const a = useApp(engine);

    async function person(role: "admin" | "member" | "visitor" = "member") {
      const u = await a.user({ role });
      const cookie = await a.signIn(u.handle);
      return { ...u, cookie };
    }
    const as = (p: { cookie: string }) => ({ cookie: p.cookie, origin: ORIGIN });
    const create = (p: { cookie: string }, body: Record<string, unknown>) =>
      a.call("POST", "/api/v1/spaces", { ...as(p), body });

    it("creates a team space, lists it first-personal, and hides it from outsiders", async () => {
      const alice = await person();
      const bob = await person();
      const res = await create(alice, {
        name: "eng",
        title: "Engineering",
        default_visibility: "internal",
      });
      expect(res.status, res.text).toBe(201);
      expect(res.json).toMatchObject({
        name: "eng",
        title: "Engineering",
        kind: "team",
        default_visibility: "internal",
        my_role: "admin",
        avatar_url: null,
        owner: { handle: alice.handle },
      });
      const list = await a.call("GET", "/api/v1/spaces", as(alice));
      expect(list.json.items.map((s: { name: string }) => s.name)).toEqual([alice.handle, "eng"]);

      expect((await a.call("GET", "/api/v1/spaces/eng", as(bob))).status).toBe(404);
      expect((await a.call("GET", "/api/v1/spaces/eng/members", as(bob))).status).toBe(404);
      expect(
        (await a.call("PATCH", "/api/v1/spaces/eng", { ...as(bob), body: { title: "x" } })).status,
      ).toBe(404);

      const taken = await create(bob, { name: alice.handle });
      expect(taken.status).toBe(409);
      expect(taken.json.error.details.reason).toBe("slug_taken");
      expect((await create(bob, { name: "Bad Name" })).status).toBe(400);
      expect((await create(bob, { name: "x2", default_visibility: "password" })).status).toBe(400);
      const visitor = await person("visitor");
      expect((await create(visitor, { name: "v-space" })).status).toBe(403);
    });

    it("lets admins change settings and members; members read, editors can't change", async () => {
      const alice = await person();
      const bob = await person();
      await create(alice, { name: "ops" });
      const add = await a.call("PUT", `/api/v1/spaces/ops/members/${bob.handle}`, {
        ...as(alice),
        body: { role: "editor" },
      });
      expect(add.status, add.text).toBe(200);
      expect(add.json).toMatchObject({
        user: { handle: bob.handle },
        role: "editor",
        added_by: { handle: alice.handle },
      });

      const seen = await a.call("GET", "/api/v1/spaces/ops", as(bob));
      expect(seen.json.my_role).toBe("editor");
      const members = await a.call("GET", "/api/v1/spaces/ops/members", as(bob));
      expect(members.json.items.map((m: { role: string }) => m.role).sort()).toEqual([
        "admin",
        "editor",
      ]);
      const denied = await a.call("PATCH", "/api/v1/spaces/ops", {
        ...as(bob),
        body: { title: "Mine now" },
      });
      expect(denied.status).toBe(403);
      expect(denied.json.error.details.need).toBe("manage");
      expect(
        (await a.call("DELETE", `/api/v1/spaces/ops/members/${alice.handle}`, as(bob))).status,
      ).toBe(403);

      const patched = await a.call("PATCH", "/api/v1/spaces/ops", {
        ...as(alice),
        body: { title: "Operations", default_visibility: "public" },
      });
      expect(patched.status, patched.text).toBe(200);
      expect(patched.json).toMatchObject({ title: "Operations", default_visibility: "public" });
      expect((await a.call("PATCH", "/api/v1/spaces/ops", { ...as(alice), body: {} })).status).toBe(
        400,
      );

      // The last admin stays; a second admin lets the first one go.
      const last = await a.call("DELETE", `/api/v1/spaces/ops/members/${alice.handle}`, as(alice));
      expect(last.status).toBe(409);
      expect(last.json.error.details.reason).toBe("last_admin");
      await a.call("PUT", `/api/v1/spaces/ops/members/${bob.handle}`, {
        ...as(alice),
        body: { role: "admin" },
      });
      expect(
        (await a.call("DELETE", `/api/v1/spaces/ops/members/${alice.handle}`, as(bob))).status,
      ).toBe(204);
      expect((await a.call("GET", "/api/v1/spaces/ops", as(alice))).status).toBe(404);
      expect(
        (
          await a.call("PUT", "/api/v1/spaces/ops/members/nobody-here", {
            ...as(bob),
            body: { role: "viewer" },
          })
        ).status,
      ).toBe(404);
    });

    it("keeps a personal space's title and members tied to its owner", async () => {
      const alice = await person();
      const title = await a.call("PATCH", `/api/v1/spaces/${alice.handle}`, {
        ...as(alice),
        body: { title: "New" },
      });
      expect(title.status).toBe(400);
      expect(title.json.error.details.reason).toBe("personal");
      const vis = await a.call("PATCH", `/api/v1/spaces/${alice.handle}`, {
        ...as(alice),
        body: { default_visibility: "internal" },
      });
      expect(vis.status).toBe(200);
      expect(vis.json).toMatchObject({ kind: "personal", default_visibility: "internal" });
      const bob = await person();
      expect(
        (
          await a.call("PUT", `/api/v1/spaces/${alice.handle}/members/${bob.handle}`, {
            ...as(alice),
            body: { role: "viewer" },
          })
        ).status,
      ).toBe(400);
    });

    it("stores a team space picture for admins and shows the owner's on a personal space", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      await create(alice, { name: "design" });
      await a.call("PUT", `/api/v1/spaces/design/members/${bob.handle}`, {
        ...as(alice),
        body: { role: "viewer" },
      });
      const put = (p: { cookie: string }, body: Uint8Array, space = "design") =>
        a.call("PUT", `/api/v1/spaces/${space}/avatar`, {
          ...as(p),
          body,
          headers: { "Content-Type": "image/png" },
        });

      expect((await put(alice, SVG)).json.error.details.reason).toBe("image_type");
      expect((await put(bob, PNG)).status).toBe(403);
      expect((await put(carol, PNG)).status).toBe(404);
      const ok = await put(alice, PNG);
      expect(ok.status, ok.text).toBe(200);
      const url = ok.json.avatar_url as string;
      expect(url).toMatch(/^\/api\/v1\/spaces\/design\/avatar\?v=[0-9a-f]{16}$/);

      const img = await a.app().request(url, { headers: { Cookie: bob.cookie } });
      expect(img.status).toBe(200);
      expect(img.headers.get("Content-Type")).toBe("image/png");
      expect(img.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(img.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
      expect((await a.app().request(url, { headers: { Cookie: carol.cookie } })).status).toBe(404);
      expect((await a.app().request(url)).status).toBe(404);

      // Personal spaces show the owner's profile picture and take none of their own.
      const personal = await put(alice, PNG, alice.handle);
      expect(personal.status).toBe(400);
      expect(personal.json.error.details.reason).toBe("personal");
      await a.call("PUT", "/api/v1/me/avatar", {
        ...as(alice),
        body: PNG,
        headers: { "Content-Type": "image/png" },
      });
      const mine = await a.call("GET", `/api/v1/spaces/${alice.handle}`, as(alice));
      expect(mine.json.avatar_url).toMatch(
        new RegExp(`^/api/v1/users/${alice.user.id}/avatar\\?v=`),
      );

      expect((await a.call("DELETE", "/api/v1/spaces/design/avatar", as(alice))).status).toBe(204);
      expect((await a.call("GET", "/api/v1/spaces/design", as(alice))).json.avatar_url).toBeNull();
      expect((await a.app().request(url, { headers: { Cookie: bob.cookie } })).status).toBe(404);
    });
  });
}
