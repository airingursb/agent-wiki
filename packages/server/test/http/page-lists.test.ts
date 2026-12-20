/** `GET /pages?shared=true` and `?trash=true` (D34). */
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { useApp } from "./app.js";

const DAY = 24 * 60 * 60 * 1000;

for (const engine of ENGINES) {
  describe(`shared and trash page lists on ${engine.name}`, () => {
    const a = useApp(engine);

    async function person() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const { secret } = await a.token(cookie, { name: "agent" });
      return { ...u, token: secret };
    }
    async function publish(token: string, title: string, visibility = "private") {
      a.clock.t += 1;
      const res = await a.call("POST", "/api/v1/pages", {
        token,
        body: { content: `<h1>${title}</h1>`, title, visibility },
      });
      expect(res.status).toBe(201);
      return res.json.page.id as string;
    }
    const list = async (token: string | undefined, query: string) => {
      const res = await a.call("GET", `/api/v1/pages?${query}`, token ? { token } : {});
      return res;
    };
    const titles = async (token: string, query: string) =>
      ((await list(token, query)).json.items as { title: string }[]).map((p) => p.title);

    it("lists only pages granted to me directly, not my own or internal ones", async () => {
      const alice = await person();
      const bob = await person();
      const granted = await publish(alice.token, "Granted to Bob");
      await publish(alice.token, "Alice private");
      await publish(alice.token, "Alice internal", "internal");
      const own = await publish(bob.token, "Bob own");
      for (const id of [granted]) {
        const g = await a.call("PUT", `/api/v1/pages/${id}/grants/${bob.handle}`, {
          token: alice.token,
          body: { scope: "read" },
        });
        expect(g.status).toBe(200);
      }
      // A grant on one's own page doesn't make it "shared with me".
      await a.call("PUT", `/api/v1/pages/${own}/grants/${alice.handle}`, {
        token: bob.token,
        body: { scope: "edit" },
      });

      expect(await titles(bob.token, "shared=true")).toEqual(["Granted to Bob"]);
      expect(await titles(bob.token, "shared=true&kind=md")).toEqual([]);
      expect(await titles(alice.token, "shared=true")).toEqual(["Bob own"]);
      // Without the flag, Bob still sees the internal page and his own.
      expect(await titles(bob.token, "shared=false")).toEqual(
        expect.arrayContaining(["Granted to Bob", "Alice internal", "Bob own"]),
      );

      const anon = await list(undefined, "shared=true");
      expect(anon.status).toBe(200);
      expect(anon.json).toEqual({ items: [], next_cursor: null });
      const bad = await list(bob.token, "shared=yes");
      expect(bad.status).toBe(400);
      expect(bad.json.error.details).toEqual({ field: "shared", reason: "invalid" });
    });

    it("lists my deleted pages, newest deletion first, with purge_at, and pages through them", async () => {
      const alice = await person();
      const bob = await person();
      const ids = [];
      for (const t of ["One", "Two", "Three"]) ids.push(await publish(alice.token, t));
      const shared = await publish(alice.token, "Shared but not Bob's to manage");
      await a.call("PUT", `/api/v1/pages/${shared}/grants/${bob.handle}`, {
        token: alice.token,
        body: { scope: "edit" },
      });
      // Delete Two, then One, then the shared page.
      const times: Record<string, number> = {};
      for (const [id, name] of [
        [ids[1], "Two"],
        [ids[0], "One"],
        [shared, "Shared"],
      ] as const) {
        a.clock.t += 1000;
        times[name] = a.clock.t;
        const del = await a.call("DELETE", `/api/v1/pages/${id}`, { token: alice.token });
        expect(del.status).toBe(200);
      }

      const first = await list(alice.token, "trash=true&limit=2");
      expect(first.status).toBe(200);
      expect(first.json.items.map((p: { title: string }) => p.title)).toEqual([
        "Shared but not Bob's to manage",
        "One",
      ]);
      expect(first.json.items[1]).toMatchObject({
        deleted_at: times.One,
        purge_at: (times.One as number) + 30 * DAY,
      });
      const second = await list(
        alice.token,
        `trash=true&limit=2&cursor=${encodeURIComponent(first.json.next_cursor)}`,
      );
      expect(second.json.items.map((p: { title: string }) => p.title)).toEqual(["Two"]);
      expect(second.json.next_cursor).toBeNull();

      // Live lists leave deleted pages out, and live pages have no purge_at.
      const live = (await list(alice.token, "owner=me")).json.items as Record<string, unknown>[];
      expect(live.map((p) => p.title)).toEqual(["Three"]);
      expect(live[0]).not.toHaveProperty("purge_at");

      // Bob had an edit grant, but can't manage the page: not in his trash.
      expect(await titles(bob.token, "trash=true")).toEqual([]);
      expect((await list(undefined, "trash=true")).json.items).toEqual([]);

      const restored = await a.call("POST", `/api/v1/pages/${ids[0]}/restore`, {
        token: alice.token,
      });
      expect(restored.status).toBe(200);
      expect(await titles(alice.token, "trash=true")).toEqual([
        "Shared but not Bob's to manage",
        "Two",
      ]);
      expect(await titles(alice.token, "trash=true&q=two")).toEqual(["Two"]);
    });
  });
}
