/**
 * A page indexed under another indexer tag is indexed again, all of it
 * (#164): the stored rows, chunks and links are replaced, for more pages than
 * one pass of the indexer takes at a time.
 */
import { RENDITION_REVISION, VERSION } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { INDEXER, INDEXER_REVISION, indexerTag } from "../../src/search/index-rows.js";
import { ORIGIN, useApp } from "../http/app.js";
import { ENGINES } from "../store/harness.js";

/** More than the indexer's batch of 20, so a rebuild takes several passes. */
const PAGES = 25;

for (const engine of ENGINES) {
  describe(`search reindex on ${engine.name}`, () => {
    const t = useApp(engine);
    let ids: string[] = [];
    let cookie = "";

    async function publishAll() {
      const u = await t.user();
      cookie = await t.signIn(u.handle);
      const out: string[] = [];
      for (let n = 0; n < PAGES; n++) {
        const link = out[0] ? `\n\nSee [the first](/p/${out[0]}).` : "";
        const content = `# Page ${n}\n\n## Part\n\nokapi number ${n}.${link}`;
        const res = await t.call("POST", "/api/v1/pages", {
          cookie,
          origin: ORIGIN,
          body: { title: `Reindex ${n}`, content, kind: "md" },
        });
        if (res.status !== 201) throw new Error(res.text);
        out.push(res.json.page.id);
        t.clock.advance(1000);
      }
      await t.indexed();
      return out;
    }

    async function state() {
      const q = t.db().kysely;
      const pages = await q
        .selectFrom("search_pages")
        .selectAll()
        .where("page_id", "in", ids)
        .orderBy("page_id")
        .execute();
      const chunks = await q
        .selectFrom("search_chunks")
        .select(["page_id", "version_id", "ordinal", "heading", "text", "terms"])
        .where("page_id", "in", ids)
        .orderBy("page_id")
        .orderBy("ordinal")
        .execute();
      const refs = await q
        .selectFrom("page_refs")
        .selectAll()
        .where("page_id", "in", ids)
        .orderBy("page_id")
        .execute();
      return { pages, chunks, refs };
    }

    /** Leaves every page as an older indexer would have: other tag, other rows. */
    async function makeStale(tag: string) {
      const q = t.db().kysely;
      await q
        .updateTable("search_pages")
        .set({ indexer: tag })
        .where("page_id", "in", ids)
        .execute();
      await q
        .updateTable("search_chunks")
        .set({ text: "stale", terms: "stale" })
        .where("page_id", "in", ids)
        .execute();
      await q
        .deleteFrom("search_chunks")
        .where("page_id", "in", ids)
        .where("ordinal", ">", 1)
        .execute();
      await q.deleteFrom("page_refs").where("page_id", "in", ids).execute();
      t.clock.advance(60_000);
    }

    const stale: Array<[string, string]> = [
      ["the rendition revision", indexerTag(INDEXER_REVISION, RENDITION_REVISION - 1)],
      ["the indexer revision", indexerTag(INDEXER_REVISION - 1)],
      ["a tag from before #164", `${INDEXER_REVISION}/${VERSION}`],
    ];

    it("indexes every page with the current tag", async () => {
      ids = await publishAll();
      const s = await state();
      expect(s.pages).toHaveLength(PAGES);
      expect(s.pages.every((p) => p.indexer === INDEXER)).toBe(true);
      expect(s.refs).toHaveLength(PAGES - 1);
    });

    for (const [what, tag] of stale) {
      it(`rebuilds all rows after a change of ${what}`, async () => {
        const before = await state();
        expect(tag).not.toBe(INDEXER);
        await makeStale(tag);
        expect((await state()).chunks).not.toEqual(before.chunks);
        await t.indexed();
        const after = await state();
        expect(after.pages.map((p) => p.indexer)).toEqual(ids.map(() => INDEXER));
        for (const [i, p] of after.pages.entries()) {
          expect(p.indexed_at, p.page_id).not.toEqual(before.pages[i]?.indexed_at);
        }
        expect(after.chunks).toEqual(before.chunks);
        expect(after.refs).toEqual(before.refs);
        // Searchable again, by the words the stale rows had lost.
        const res = await t.call("GET", "/api/v1/search?q=okapi&limit=50", {
          cookie,
          origin: ORIGIN,
        });
        expect(res.status).toBe(200);
        const found = new Set(res.json.body.items.map((h: { page: { id: string } }) => h.page.id));
        expect(found.size).toBe(PAGES);
      });
    }

    it("leaves pages alone when the tag is current", async () => {
      const before = await state();
      t.clock.advance(60_000);
      await t.indexed();
      expect(await state()).toEqual(before);
    });
  });
}
