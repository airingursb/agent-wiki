import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

type Item = {
  id: string;
  kind: string;
  unread: boolean;
  created_at: number;
  page: { id: string; title: string };
  actor: { handle: string };
  excerpt: string | null;
  handoff: { state: string } | null;
  version: { number: number } | null;
  scope: string | null;
};

for (const engine of ENGINES) {
  describe(`notifications on ${engine.name}`, () => {
    const t = useApp(engine);

    async function person(role: "admin" | "member" = "member") {
      const u = await t.user({ role });
      const cookie = await t.signIn(u.handle);
      const send = async (method: string, path: string, body?: unknown) => {
        t.clock.advance(10);
        return t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body });
      };
      const ok = async (method: string, path: string, body?: unknown) => {
        const res = await send(method, path, body);
        if (res.status >= 300) throw new Error(`${method} ${path}: ${res.text}`);
        return res.json;
      };
      return {
        ...u,
        send,
        ok,
        page: async (o: Record<string, unknown> = {}) =>
          (
            await ok("POST", "/pages", {
              content: "x",
              title: "Plan",
              visibility: "internal",
              ...o,
            })
          ).page.id as string,
        say: async (page: string, body: string, parent?: string) =>
          (await ok("POST", `/pages/${page}/comments`, { body, parent_id: parent })).id as string,
        list: async (q = "") =>
          (await ok("GET", `/notifications${q}`)) as {
            items: Item[];
            next_cursor: string | null;
            unread: number;
          },
      };
    }
    const brief = (r: { items: Item[] }) =>
      r.items.map((n) => `${n.kind}: ${n.excerpt ?? n.scope ?? n.version?.number ?? "-"}`);

    it("tells about comments, replies, mentions and resolved threads, once each", async () => {
      const a = await person();
      const b = await person();
      const c = await person();
      const page = await a.page();
      const root = await b.say(page, "first\n\n  thought");
      await c.say(page, `what about @${b.handle}`, root);
      await a.say(page, "good point", root);
      await a.ok("POST", `/comments/${root}/resolve`, { note: "fixed" });
      expect(brief(await a.list())).toEqual([
        `comment: what about @${b.handle}`,
        "comment: first thought",
      ]);
      expect(brief(await b.list())).toEqual([
        "resolved: fixed",
        "reply: good point",
        `mention: what about @${b.handle}`,
      ]);
      expect(brief(await c.list())).toEqual(["reply: good point"]);
      const [n] = (await a.list()).items as [Item];
      expect(n).toMatchObject({ page: { id: page, title: "Plan" }, actor: { handle: c.handle } });
    });

    it("tells about new versions of pages I own or follow, and pages shared with me", async () => {
      const a = await person();
      const b = await person();
      const c = await person();
      const page = await a.page({ visibility: "private" });
      await a.ok("PUT", `/pages/${page}/grants/${b.handle}`, { scope: "edit" });
      expect(brief(await b.list())).toEqual(["shared: edit"]);
      await b.ok("POST", `/pages/${page}/versions`, { content: "y", force: true, note: "numbers" });
      expect(brief(await a.list())).toEqual(["published: numbers"]);
      await a.ok("PUT", `/pages/${page}/grants/${c.handle}`, { scope: "read" });
      await c.send("PUT", `/pages/${page}/subscription`);
      await b.ok("POST", `/pages/${page}/versions`, { content: "z", force: true });
      expect(brief(await c.list())).toEqual(["published: 3", "shared: read"]);
      // Without access there is nothing to tell.
      await a.ok("DELETE", `/pages/${page}/grants/${c.handle}`).catch(() => {});
      expect(await c.list()).toEqual({ items: [], next_cursor: null, unread: 0 });
    });

    it("tells the target of a handoff, and whoever asked how it ended", async () => {
      const a = await person();
      const b = await person();
      const page = await a.page();
      await a.ok("PUT", `/pages/${page}/grants/${b.handle}`, { scope: "edit" });
      const thread = await b.say(page, "wrong number");
      const h = await b.ok("POST", `/comments/${thread}/handoffs`, { note: "please fix" });
      expect(brief(await a.list())).toEqual(["handoff: please fix", "comment: wrong number"]);
      await a.ok("POST", `/handoffs/${h.id}/claim`, {});
      await a.ok("POST", `/handoffs/${h.id}/working`, { note: "on it" });
      expect(brief(await b.list())).toEqual(["shared: edit"]);
      const v = await a.ok("POST", `/pages/${page}/versions`, { content: "ok", force: true });
      await a.ok("POST", `/handoffs/${h.id}/done`, { version: v.version.id, note: "fixed it" });
      const got = await b.list();
      expect(brief(got)).toEqual(["handoff_result: fixed it", "shared: edit"]);
      expect(got.items[0]?.handoff?.state).toBe("done");
    });

    it("follows access and deletion, for the count too", async () => {
      const a = await person();
      const b = await person();
      const page = await a.page();
      const root = await b.say(page, "mine");
      const reply = await a.say(page, "secret answer", root);
      expect((await b.list()).unread).toBe(1);
      await a.ok("PATCH", `/pages/${page}`, { visibility: "private" });
      expect(await b.list()).toMatchObject({ items: [], unread: 0 });
      await a.ok("PATCH", `/pages/${page}`, { visibility: "internal" });
      expect((await b.list()).unread).toBe(1);
      await a.send("DELETE", `/comments/${reply}`);
      expect((await b.list()).unread).toBe(0);
    });

    it("tells managers, and nobody else, about access requests (D38)", async () => {
      const a = await person();
      const b = await person();
      const c = await person();
      const page = await a.page();
      await b.say(page, "I read this one");
      t.clock.advance(10);
      await t
        .db()
        .kysely.insertInto("events")
        .values({
          id: `ev_req${page.slice(3, 12)}`,
          type: "access.requested",
          page_id: page,
          actor_id: c.user.id,
          payload: JSON.stringify({ page, request: "ar_x", requester: c.user.id, scope: "edit" }),
          created_at: t.clock.now(),
        })
        .execute();
      expect(brief(await a.list())[0]).toBe("access_request: edit");
      expect(brief(await b.list())).toEqual([]);
      expect(brief(await c.list())).toEqual([]);
    });

    it("marks everything up to a time as seen, and never goes back", async () => {
      const a = await person();
      const b = await person();
      const page = await a.page();
      for (const text of ["one", "two", "three"]) await b.say(page, text);
      const all = await a.list();
      expect([all.unread, all.items.map((n) => n.unread)]).toEqual([3, [true, true, true]]);
      const second = all.items[1] as Item;
      expect(await a.ok("POST", "/notifications/read", { up_to: second.created_at })).toEqual({
        unread: 1,
      });
      expect(brief(await a.list("?unread=true"))).toEqual(["comment: three"]);
      expect((await a.list()).items.map((n) => n.unread)).toEqual([true, false, false]);
      await a.ok("POST", "/notifications/read", { up_to: 1 });
      expect((await a.list()).unread).toBe(1);
      expect((await a.send("POST", "/notifications/read", {})).status).toBe(400);
      expect((await t.call("GET", "/api/v1/notifications")).status).toBe(401);
    });

    it("pages through a long list without gaps or repeats, shares included", async () => {
      const a = await person();
      const b = await person();
      const page = await a.page();
      const want: string[] = [];
      for (let i = 0; i < 105; i++) {
        await t
          .db()
          .kysely.insertInto("events")
          .values({
            id: `ev_${String(i).padStart(3, "0")}${page.slice(3, 12)}`,
            type: "page.published",
            page_id: page,
            actor_id: b.user.id,
            payload: JSON.stringify({ page, version: { id: "v_x", number: i + 2 }, note: `n${i}` }),
            created_at: t.clock.now() + Math.floor(i / 3),
          })
          .execute();
        want.unshift(`published: n${i}`);
      }
      t.clock.advance(1000);
      const theirs = await b.page({ visibility: "private" });
      await b.ok("PUT", `/pages/${theirs}/grants/${a.handle}`, { scope: "read" });
      await t
        .db()
        .kysely.updateTable("grants")
        .set({ created_at: t.clock.now() - 500_000 })
        .where("page_id", "=", theirs)
        .execute();
      const got: string[] = [];
      let cursor = "";
      do {
        const r = await a.list(`?limit=20${cursor}`);
        expect(r.unread).toBe(100);
        got.push(...brief(r));
        cursor = r.next_cursor ? `&cursor=${encodeURIComponent(r.next_cursor)}` : "";
      } while (cursor);
      expect(got).toHaveLength(106);
      expect(got.at(-1)).toBe("shared: read");
      expect(new Set(got.slice(0, -1))).toEqual(new Set(want));
    });
  });
}
