import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const ISSUE = "https://github.com/acme/app/issues/12";

for (const engine of ENGINES) {
  describe(`page links on ${engine.name}`, () => {
    const t = useApp(engine);

    async function person() {
      const u = await t.user();
      const cookie = await t.signIn(u.handle);
      return {
        ...u,
        send: (method: string, path: string, body?: unknown) =>
          t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body }),
      };
    }

    it("sets links on publish, replaces them with PATCH and says so in an event", async () => {
      const a = await person();
      const made = await a.send("POST", "/pages", {
        content: "x",
        links: [{ rel: "issue", url: ISSUE }],
      });
      expect(made.json.page.links).toEqual([{ rel: "issue", url: ISSUE }]);
      const id = made.json.page.id;
      const links = [
        { rel: "pr", url: "https://github.com/acme/app/pull/13" },
        { rel: "issue", url: ISSUE },
      ];
      t.clock.advance(5);
      const patched = await a.send("PATCH", `/pages/${id}`, { links });
      expect(patched.json.links).toEqual(links);
      expect(patched.json.updated_at).toBeGreaterThan(made.json.page.updated_at);
      const events = await a.send("GET", `/pages/${id}/events`);
      expect(events.json.items.at(-1).data.changed).toEqual(["links"]);
      expect((await a.send("PATCH", `/pages/${id}`, { links: [] })).json.links).toEqual([]);
    });

    it("lets editors change them, not readers", async () => {
      const a = await person();
      const b = await person();
      const id = (await a.send("POST", "/pages", { content: "x" })).json.page.id;
      const body = { links: [{ rel: "issue", url: ISSUE }] };
      expect((await b.send("PATCH", `/pages/${id}`, body)).status).toBe(404);
      await a.send("PUT", `/pages/${id}/grants/${b.handle}`, { scope: "read" });
      expect((await b.send("PATCH", `/pages/${id}`, body)).status).toBe(403);
      await a.send("PUT", `/pages/${id}/grants/${b.handle}`, { scope: "edit" });
      expect((await b.send("PATCH", `/pages/${id}`, body)).status).toBe(200);
    });

    it("finds the pages for a URL, readable ones only", async () => {
      const a = await person();
      const b = await person();
      const links = [{ rel: "task", url: "https://t.example/7?x=1" }];
      const open = await a.send("POST", "/pages", { content: "x", links, visibility: "internal" });
      await a.send("POST", "/pages", { content: "y", links });
      const find = async (who: typeof a, url: string) =>
        (await who.send("GET", `/pages?link=${encodeURIComponent(url)}`)).json.items.map(
          (p: { id: string }) => p.id,
        );
      expect(await find(a, "HTTPS://T.example:443/7?x=1")).toHaveLength(2);
      expect(await find(b, "https://t.example/7?x=1")).toEqual([open.json.page.id]);
      expect(await find(a, "https://t.example/7")).toEqual([]);
      expect((await a.send("GET", "/pages?link=nope")).status).toBe(400);
    });

    it("refuses links that aren't http(s)", async () => {
      const a = await person();
      for (const links of [
        [{ rel: "x", url: "javascript:alert(1)" }],
        "x",
        [{ rel: "X", url: ISSUE }],
      ])
        expect((await a.send("POST", "/pages", { content: "x", links })).status).toBe(400);
    });
  });
}
