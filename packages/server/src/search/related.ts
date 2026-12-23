/**
 * Pages related to one (§13.4, D39). Like search, every step looks only at
 * pages the actor can read, counting how uncommon a word is included, and a
 * reason names only what they can see: folders whose tree is hidden from them
 * don't count.
 */
import { type Actor, type QueryTerm, searchTokens } from "@awiki/core";
import { sql } from "kysely";
import type { PagesTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { getUser } from "../store/users.js";
import { scopeIds, termHits } from "./query.js";
import type { Vectors } from "./vectors.js";

export type ReasonType =
  "links_to" | "linked_from" | "shared_link" | "content" | "terms" | "folder" | "owner" | "space";

export interface Related {
  pageId: string;
  score: number;
  reasons: { type: ReasonType; detail: string }[];
}

const WEIGHT = { links_to: 0.5, linked_from: 0.5, shared_link: 0.4, folder: 0.25 } as const;
/** Sharing all of a page's telling words. */
const TERMS_WEIGHT = 0.7;
/** Similar as a whole, by their vectors, when there are any (D41). */
const CONTENT_WEIGHT = 0.6;
const CONTENT_ABOVE = 0.25;
/** Same owner or space says little, so neither lists a page by itself. */
const HINT_WEIGHT = 0.05;

/** Frequent words of the page that are looked up, and the most telling of them that are compared. */
const LOOKUP = 40;
const COMPARE = 25;
/** Fewer shared words than this, or a smaller share, is a coincidence. */
const MIN_SHARED = 3;
const MIN_SHARE = 0.12;

const COMMON = new Set(
  "about after also and are because been before but can could does for from had has have how into its more most not one only other our out over should some such than that the their them then there these they this those through use used using very was were what when where which while who will with would you your".split(
    " ",
  ),
);

interface Word {
  term: QueryTerm;
  /** As the page writes it, for the reason. */
  text: string;
  times: number;
}

/** The page's most frequent words, those of its title and headings counted three times. */
async function frequentWords(ctx: Ctx, pageId: string): Promise<Word[]> {
  const chunks = await ctx.q
    .selectFrom("search_chunks")
    .select(["ordinal", "heading", "text"])
    .where("page_id", "=", pageId)
    .orderBy("ordinal")
    .limit(200)
    .execute();
  const words = new Map<string, Word>();
  const add = (text: string, times: number) => {
    for (const t of searchTokens(text)) {
      const word = text.slice(t.start, t.end);
      // Single characters, numbers and small words say nothing about the subject.
      if (word.length < (t.token.startsWith("c") ? 2 : 3)) continue;
      if (/^\p{N}+$/u.test(word) || COMMON.has(word.toLowerCase())) continue;
      const seen = words.get(t.token);
      if (seen) seen.times += times;
      else words.set(t.token, { term: { tokens: [t.token], prefix: false }, text: word, times });
    }
  };
  for (const c of chunks) {
    add(c.text, c.ordinal === 0 ? 3 : 1);
    if (c.heading) add(c.heading.split(" › ").pop() as string, 3);
  }
  return [...words.values()].sort((a, b) => b.times - a.times).slice(0, LOOKUP);
}

interface Shared {
  pageId: string;
  /** Share of the page's telling words, by weight. */
  share: number;
  words: string[];
}

async function sharedWords(ctx: Ctx, actor: Actor, page: PagesTable): Promise<Shared[]> {
  const words = await frequentWords(ctx, page.id);
  if (words.length === 0) return [];
  const ids = scopeIds(ctx, actor, {});
  const hits = (list: Word[]) =>
    sql.join(
      list.map(
        (w, i) =>
          sql`SELECT ${sql.lit(i)} AS term, h.page_id FROM (${termHits(ctx, w.term, ids)}) AS h`,
      ),
      sql` UNION ALL `,
    );
  const { rows: counts } = await sql<{ term: number; pages: number; total: number }>`
    SELECT term, count(DISTINCT page_id) AS pages, (SELECT count(*) FROM (${ids}) AS scope) AS total
    FROM (${hits(words)}) AS hits GROUP BY term`.execute(ctx.q);
  const telling = counts
    .map((c) => ({
      word: words[Number(c.term)] as Word,
      // On this page only: nothing to share. On most pages: not about the subject.
      weight:
        Number(c.pages) < 2 || Number(c.pages) > Math.max(2, Number(c.total) / 2)
          ? 0
          : Math.log(1 + Number(c.total) / Number(c.pages)),
    }))
    .filter((w) => w.weight > 0)
    .map((w) => ({ ...w, weight: w.weight * (1 + Math.log(w.word.times)) }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, COMPARE);
  if (telling.length < MIN_SHARED) return [];
  const all = telling.reduce((sum, w) => sum + w.weight, 0);
  const { rows } = await sql<{ page_id: string; term: number }>`
    SELECT DISTINCT page_id, term FROM (${hits(telling.map((w) => w.word))}) AS hits
    WHERE page_id <> ${page.id}`.execute(ctx.q);
  const byPage = new Map<string, number[]>();
  for (const r of rows) byPage.set(r.page_id, [...(byPage.get(r.page_id) ?? []), Number(r.term)]);
  return [...byPage].flatMap(([pageId, terms]) => {
    const shared = terms.map((i) => telling[i] as (typeof telling)[0]);
    const share = shared.reduce((sum, w) => sum + w.weight, 0) / all;
    if (shared.length < MIN_SHARED || share < MIN_SHARE) return [];
    const top = shared.sort((a, b) => b.weight - a.weight).slice(0, 5);
    return [{ pageId, share, words: top.map((w) => w.word.text) }];
  });
}

export async function relatedPages(
  ctx: Ctx,
  actor: Actor,
  page: PagesTable,
  o: {
    limit: number;
    canSeeFolder: (folderId: string) => Promise<boolean>;
    vectors?: Vectors;
  },
): Promise<Related[]> {
  const ids = scopeIds(ctx, actor, {}) as never;
  const found = new Map<string, { type: ReasonType; detail: string; weight: number }[]>();
  const add = (pageId: string, type: ReasonType, detail: string, weight: number) => {
    if (pageId !== page.id)
      found.set(pageId, [...(found.get(pageId) ?? []), { type, detail, weight }]);
  };

  const to = await ctx.q
    .selectFrom("page_refs")
    .innerJoin("pages", "pages.id", "page_refs.target_id")
    .select(["pages.id", "pages.title"])
    .where("page_refs.page_id", "=", page.id)
    .where("pages.id", "in", ids)
    .execute();
  const from = await ctx.q
    .selectFrom("page_refs")
    .innerJoin("pages", "pages.id", "page_refs.page_id")
    .select(["pages.id", "pages.title"])
    .where("page_refs.target_id", "=", page.id)
    .where("pages.id", "in", ids)
    .execute();
  const links = await ctx.q
    .selectFrom("page_links as mine")
    .innerJoin("page_links as theirs", "theirs.url", "mine.url")
    .select(["theirs.page_id", "theirs.url"])
    .where("mine.page_id", "=", page.id)
    .where("theirs.page_id", "in", ids)
    .execute();
  const folders = await ctx.q
    .selectFrom("folder_items as mine")
    .innerJoin("folder_items as theirs", "theirs.folder_id", "mine.folder_id")
    .innerJoin("folders", "folders.id", "mine.folder_id")
    .select(["theirs.page_id", "folders.id as folder_id", "folders.name"])
    .where("mine.page_id", "=", page.id)
    .where("theirs.page_id", "in", ids)
    .execute();
  const words = await sharedWords(ctx, actor, page);
  for (const r of to) add(r.id, "links_to", r.title, WEIGHT.links_to);
  for (const r of from) add(r.id, "linked_from", r.title, WEIGHT.linked_from);
  for (const r of links) add(r.page_id, "shared_link", r.url, WEIGHT.shared_link);
  const visible = new Map<string, boolean>();
  for (const r of folders) {
    if (!visible.has(r.folder_id)) visible.set(r.folder_id, await o.canSeeFolder(r.folder_id));
    if (visible.get(r.folder_id)) add(r.page_id, "folder", r.name, WEIGHT.folder);
  }
  for (const w of words) add(w.pageId, "terms", w.words.join(", "), TERMS_WEIGHT * w.share);
  if (o.vectors) {
    const all = await scopeIds(ctx, actor, {}).execute();
    // Two texts on any subject are more alike than a question and its answer.
    const min = Math.min(0.9, o.vectors.embedder.config.min + CONTENT_ABOVE);
    const alike = await o.vectors.alike(ctx, page.id, new Set(all.map((r) => r.id)), min);
    for (const a of alike)
      add(a.pageId, "content", `${Math.round(a.score * 100)}% alike`, CONTENT_WEIGHT * a.score);
  }
  if (found.size === 0) return [];

  const rows = await ctx.q
    .selectFrom("pages")
    .innerJoin("spaces", "spaces.id", "pages.space_id")
    .select(["pages.id", "pages.owner_id", "pages.space_id", "pages.updated_at", "spaces.name"])
    .where("pages.id", "in", [...found.keys()])
    .execute();
  const owner = await getUser(ctx, page.owner_id);
  const out = rows.map((r) => {
    if (r.owner_id === page.owner_id && owner) add(r.id, "owner", `@${owner.handle}`, HINT_WEIGHT);
    if (r.space_id === page.space_id) add(r.id, "space", r.name, HINT_WEIGHT);
    const reasons = (found.get(r.id) ?? []).sort((a, b) => b.weight - a.weight);
    const score = Math.min(
      1,
      reasons.reduce((sum, x) => sum + x.weight, 0),
    );
    return {
      pageId: r.id,
      updatedAt: r.updated_at,
      score: Math.round(score * 100) / 100,
      reasons: reasons.map(({ type, detail }) => ({ type, detail })),
    };
  });
  return out
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    .slice(0, o.limit)
    .map(({ pageId, score, reasons }) => ({ pageId, score, reasons }));
}
