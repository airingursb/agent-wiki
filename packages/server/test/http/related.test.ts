import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

type Item = { page: { id: string }; score: number; reasons: { type: string; detail: string }[] };

for (const engine of ENGINES) {
  describe(`related pages on ${engine.name}`, () => {
    const t = useApp(engine);

    async function person() {
      const u = await t.user();
      const cookie = await t.signIn(u.handle);
      const send = (method: string, path: string, body?: unknown) =>
        t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body });
      return {
        ...u,
        send,
        async publish(title: string, content: string, o: Record<string, unknown> = {}) {
          const body = { title, content, kind: "md", visibility: "internal", ...o };
          const res = await send("POST", "/pages", body);
          if (res.status !== 201) throw new Error(res.text);
          t.clock.advance(1000);
          return res.json.page.id as string;
        },
        async related(id: string, limit = 10): Promise<Item[]> {
          await t.indexed();
          const res = await send("GET", `/pages/${id}/related?limit=${limit}`);
          if (res.status !== 200) throw new Error(res.text);
          return res.json.items;
        },
      };
    }
    const types = (i?: Item) => i?.reasons.map((r) => r.type);

    it("follows links between pages, both ways, and shared outside links", async () => {
      const a = await person();
      const issue = { rel: "issue", url: "https://x.example/1" };
      const target = await a.publish("Target", "one", { links: [issue] });
      const byId = await a.publish("By id", `see [it](http://localhost:7420/p/${target})`);
      const slug = (await a.send("GET", `/pages/${target}`)).json.page.address;
      const byAddress = await a.publish("By address", `see [it](${slug})`);
      const twin = await a.publish("Twin", "two", { links: [{ ...issue, rel: "task" }] });
      await a.publish("Nothing in common", "three");
      const items = await a.related(target);
      expect(items.map((i) => i.page.id).sort()).toEqual([byId, byAddress, twin].sort());
      expect(types(items.find((i) => i.page.id === byAddress))).toEqual([
        "linked_from",
        "owner",
        "space",
      ]);
      expect(items.find((i) => i.page.id === twin)?.reasons[0]).toEqual({
        type: "shared_link",
        detail: "https://x.example/1",
      });
      expect((await a.related(byId))[0]?.reasons[0]).toEqual({
        type: "links_to",
        detail: "Target",
      });
    });

    it("compares uncommon words, Chinese ones too", async () => {
      const a = await person();
      for (let i = 0; i < 6; i++) await a.publish(`Noise ${i}`, `the weekly notes number ${i}`);
      const one = await a.publish("缓存击穿复盘", "缓存 击穿 热点 redis singleflight 的复盘");
      const two = await a.publish("Redis 热点治理", "热点 缓存 用 redis 和 singleflight 限流");
      const items = await a.related(one);
      expect(items.map((i) => i.page.id)).toEqual([two]);
      expect(items[0]?.reasons[0]?.type).toBe("terms");
      expect(items[0]?.reasons[0]?.detail).toContain("singleflight");
    });

    it("counts a shared folder only for people who can see it", async () => {
      const a = await person();
      const b = await person();
      const folder = (await a.send("POST", `/spaces/${a.handle}/folders`, { name: "Secret plan" }))
        .json.id;
      const one = await a.publish("F1", "x", { folder });
      const two = await a.publish("F2", "y", { folder });
      expect((await a.related(one))[0]).toMatchObject({
        page: { id: two },
        reasons: [{ type: "folder", detail: "Secret plan" }, { type: "owner" }, { type: "space" }],
      });
      expect(await b.related(one)).toEqual([]);
    });

    it("leaves out pages the caller can't read, and hides the page itself from others", async () => {
      const a = await person();
      const b = await person();
      const words = "axolotl habitat salinity thermocline sampling";
      const open = await a.publish("Open", words);
      const secret = await a.publish("Secret", `${words} /p/${open}`, { visibility: "private" });
      expect((await a.related(open)).map((i) => i.page.id)).toEqual([secret]);
      expect(await b.related(open)).toEqual([]);
      expect((await b.send("GET", `/pages/${secret}/related`)).status).toBe(404);
      expect((await a.send("GET", `/pages/${open}/related?limit=99`)).status).toBe(400);
    });
  });
}
