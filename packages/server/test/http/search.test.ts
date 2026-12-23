import { describe, expect, it } from "vitest";
import { ENGINES, uniq } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

type Hit = {
  page: { id: string; title: string };
  version: { number: number };
  heading: string | null;
  snippet: { text: string; highlights: [number, number][] } | null;
};

for (const engine of ENGINES) {
  describe(`search on ${engine.name}`, () => {
    const t = useApp(engine);

    async function person(role: "admin" | "member" | "visitor" = "member") {
      const u = await t.user({ role });
      const cookie = await t.signIn(u.handle);
      const send = (method: string, path: string, body?: unknown) =>
        t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body });
      return {
        ...u,
        send,
        async publish(title: string, content: string, o: Record<string, unknown> = {}) {
          const res = await send("POST", "/pages", { title, content, kind: "md", ...o });
          if (res.status !== 201) throw new Error(res.text);
          t.clock.advance(1000);
          return res.json.page as { id: string; slug: string };
        },
        async search(q: string, more = "") {
          await t.indexed();
          const res = await send("GET", `/search?q=${encodeURIComponent(q)}${more}`);
          if (res.status !== 200) throw new Error(res.text);
          return res.json as Record<"title" | "body", { items: Hit[]; more: boolean }> & {
            semantic: null;
          };
        },
      };
    }
    const ids = (g: { items: Hit[] }) => g.items.map((h) => h.page.id);

    it("finds titles and text, each page once, with the section and highlights", async () => {
      const a = await person();
      const w = uniq("zebra").split("-")[0] as string;
      const one = await a.publish(`About ${w}`, `# Intro\n\nNothing on ${w} here.`);
      const two = await a.publish(
        "Numbers",
        `# Report\n\n## Latency\n\nThe **p99** of ${w} is 40 ms.\n\n## Other\n\ntext`,
      );
      const r = await a.search(w);
      expect(ids(r.title)).toEqual([one.id]);
      expect(ids(r.body)).toEqual([two.id]);
      expect(r.semantic).toBeNull();
      const hit = r.body.items[0] as Hit;
      expect(hit.heading).toBe("Report › Latency");
      expect(hit.snippet?.text).toBe(`The p99 of ${w} is 40 ms.`);
      expect(hit.snippet?.highlights.map(([x, y]) => hit.snippet?.text.slice(x, y))).toEqual([w]);
      expect(hit.version.number).toBe(1);
    });

    it("finds Chinese text by one, two or more characters", async () => {
      const a = await person();
      const p = await a.publish("季度总结", "## 结论\n\n本季度接口延迟下降了三成。");
      await a.publish("别的", "接口没有变化，延期一周。");
      for (const q of ["延迟", "迟", "接口延迟", "延迟 三成"]) {
        expect(ids((await a.search(q)).body), q).toEqual([p.id]);
      }
      expect(ids((await a.search("季度")).title)).toEqual([p.id]);
      expect(ids((await a.search("迟延")).body)).toEqual([]);
    });

    it("needs every word, in any section, and matches words from their start", async () => {
      const a = await person();
      const p = await a.publish("Doc", "# A\n\nquokka notes\n\n# B\n\nwombat Résumé");
      await a.publish("Doc two", "quokka only");
      expect(ids((await a.search("quokka wombat")).body)).toEqual([p.id]);
      expect(ids((await a.search("WOMB resume")).body)).toEqual([p.id]);
      expect(ids((await a.search("ombat")).body)).toEqual([]);
      expect(ids((await a.search("quokka absentword")).body)).toEqual([]);
      expect(ids((await a.search("!!! ???")).body)).toEqual([]);
    });

    it("ranks an exact title first and the section that says it most", async () => {
      const a = await person();
      const later = "numbat field guide";
      const guide = await a.publish(later, "x");
      const exact = await a.publish("Numbat", "x");
      const other = await a.publish("The numbat", "x");
      expect(ids((await a.search("numbat")).title)).toEqual([exact.id, guide.id, other.id]);
      const weak = await a.publish("w1", `bilby ${"filler ".repeat(150)}`);
      const strong = await a.publish("w2", "bilby, bilby and bilby");
      await a.publish("w3", `bilby ${"filler ".repeat(190)}`);
      const r = await a.search("bilby", "&limit=2");
      expect(ids(r.body)).toEqual([strong.id, weak.id]);
      expect(r.body.more).toBe(true);
    });

    it("follows new versions, renames, deletion and restore", async () => {
      const a = await person();
      const p = await a.publish("Moves", "oldnarwhal text");
      expect(ids((await a.search("oldnarwhal")).body)).toEqual([p.id]);
      await a.send("POST", `/pages/${p.id}/versions`, { content: "newnarwhal text", force: true });
      expect(ids((await a.search("oldnarwhal")).body)).toEqual([]);
      const r = await a.search("newnarwhal");
      expect(r.body.items[0]?.version.number).toBe(2);
      await a.send("PATCH", `/pages/${p.id}`, { slug: "dugong-place" });
      expect(ids((await a.search("dugong")).title)).toEqual([p.id]);
      await a.send("DELETE", `/pages/${p.id}`);
      expect(ids((await a.search("newnarwhal")).body)).toEqual([]);
      await a.send("POST", `/pages/${p.id}/restore`);
      expect(ids((await a.search("newnarwhal")).body)).toEqual([p.id]);
    });

    it("filters by space, folder with subfolders, kind, owner and time", async () => {
      const a = await person();
      const b = await person();
      const top = (await a.send("POST", `/spaces/${a.handle}/folders`, { name: "Top" })).json;
      const sub = (
        await a.send("POST", `/spaces/${a.handle}/folders`, { name: "Sub", parent_id: top.id })
      ).json;
      const inSub = await a.publish("f1", "echidna", { folder: sub.id, visibility: "internal" });
      const since = t.clock.now() - 1;
      const loose = await a.publish("f2", "<p>echidna</p>", {
        kind: "html",
        visibility: "internal",
      });
      const theirs = await b.publish("f3", "echidna", { visibility: "internal" });
      const got = async (more: string) => ids((await a.search("echidna", more)).body).sort();
      expect(await got("")).toEqual([inSub.id, loose.id, theirs.id].sort());
      expect(await got(`&folder=${top.id}`)).toEqual([inSub.id]);
      expect(await got(`&space=${b.handle}`)).toEqual([theirs.id]);
      expect(await got("&kind=html")).toEqual([loose.id]);
      expect(await got("&owner=me")).toEqual([inSub.id, loose.id].sort());
      expect(await got(`&owner=${b.handle}`)).toEqual([theirs.id]);
      expect(await got(`&updated_after=${since}`)).toEqual([loose.id, theirs.id].sort());
      // Things the caller can't see match nothing, like things that don't exist.
      expect(ids((await b.search("echidna", `&folder=${top.id}`)).body)).toEqual([]);
      expect(await got("&space=no-such-space")).toEqual([]);
    });

    it("rejects bad arguments", async () => {
      for (const q of ["", "q=", "q=x&limit=0", "q=x&limit=51", "q=x&kind=pdf", "q=x&folder=1"]) {
        expect((await t.call("GET", `/api/v1/search?${q}`)).status, q).toBe(400);
      }
    });

    it("gives signed-out callers public pages only", async () => {
      const a = await person();
      await a.publish("s1", "platypus", { visibility: "internal" });
      const open = await a.publish("s2", "platypus", { visibility: "public" });
      await t.indexed();
      const res = await t.call("GET", "/api/v1/search?q=platypus");
      expect(ids(res.json.body)).toEqual([open.id]);
    });

    /**
     * §20.3 item 1. A mixed world: what each person finds is what they can
     * read, and stays exactly the same, order and `more` included, when the
     * pages they can't read are gone.
     */
    it("never returns, counts or hints at pages the caller can't read", {
      timeout: 60_000,
    }, async () => {
      const people = [
        await person("admin"),
        await person(),
        await person(),
        await person("visitor"),
      ];
      const words = ["ibex", "oryx", "kudu", "gnu", "延迟", "报告"];
      let seed = 7;
      const rand = (n: number) => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
        return (seed >> 8) % n;
      };
      const text = () => Array.from({ length: 1 + rand(9) }, () => words[rand(6)]).join(" ");
      const pages: { id: string; owner: number }[] = [];
      for (let i = 0; i < 40; i++) {
        const owner = rand(4);
        const visibility = ["private", "internal", "public", "password"][rand(4)] as string;
        const p = await (people[owner] as (typeof people)[0]).publish(
          `${rand(2) ? text() : "plain"} ${i}`,
          `# ${text()}\n\n${text()}\n\n## ${text()}\n\n${text()}`,
          { visibility, ...(visibility === "password" ? { password: "long enough" } : {}) },
        );
        pages.push({ id: p.id, owner });
        if (rand(3) === 0) {
          const other = people[(owner + 1 + rand(3)) % 4] as (typeof people)[0];
          await people[owner]?.send("PUT", `/pages/${p.id}/grants/${other.handle}`, {
            scope: "read",
          });
        }
      }
      const queries = [...words, "ibex oryx", "gnu 延迟", "ku", "延迟 报告 kudu"];
      const bob = people[1] as (typeof people)[0];
      const ask = async () => {
        const out = [];
        for (const q of queries) {
          const r = await bob.search(q, "&limit=4");
          out.push([q, ids(r.title), r.title.more, ids(r.body), r.body.more]);
        }
        return out;
      };
      const readable = async (who: (typeof people)[0]) => {
        const out = new Set<string>();
        for (const p of pages) {
          if ((await who.send("GET", `/pages/${p.id}`)).status === 200) out.add(p.id);
        }
        return out;
      };
      for (const who of people) {
        const can = await readable(who);
        const seen = new Set<string>();
        for (const q of words) {
          const r = await who.search(q, "&limit=50");
          for (const id of [...ids(r.title), ...ids(r.body)]) {
            if (pages.some((p) => p.id === id)) seen.add(id); // not another test's page
          }
        }
        expect([...seen].filter((id) => !can.has(id))).toEqual([]);
        expect(seen.size).toBeGreaterThan(5);
        expect(seen.size).toBe(can.size); // every page has some of the words
      }
      const before = await ask();
      const can = await readable(bob);
      expect(can.size).toBeLessThan(pages.length);
      const hidden = pages.filter((p) => !can.has(p.id));
      for (const p of hidden) {
        expect((await people[p.owner]?.send("DELETE", `/pages/${p.id}`))?.status).toBe(200);
      }
      const gone = hidden.map((p) => p.id);
      await t.db().kysely.deleteFrom("search_chunks").where("page_id", "in", gone).execute();
      expect(await ask()).toEqual(before);
    });

    it("indexes pages that were there before an upgrade", async () => {
      const a = await person();
      const p = await a.publish("Backfill", "tapir");
      await t.indexed();
      await t.db().kysely.updateTable("search_pages").set({ indexer: "0/old" }).execute();
      await t.db().kysely.deleteFrom("search_chunks").execute();
      expect(ids((await a.search("tapir")).body)).toEqual([p.id]);
    });
  });
}
