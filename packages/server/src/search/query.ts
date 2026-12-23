/**
 * Keyword search over `search_chunks` (§13.3, D39), for both engines.
 *
 * Every step works on `scope`: the pages the actor can read that pass the
 * filters. That includes how rare a word is, which weighs it in the ranking.
 * The engines' own ranking (`bm25`) counts words over all pages, so using it
 * would let someone learn from the order of results what private pages say.
 */
import {
  type Actor,
  fts5Query,
  type PermissionTables,
  type QueryTerm,
  readableWhere,
  type Snippet,
  searchSnippet,
  tsQuery,
} from "@awiki/core";
import { type Kysely, type RawBuilder, type Selectable, sql } from "kysely";
import type { Db } from "../db/connect.js";
import type { PagesTable, SearchChunksTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { type Clock, readCtx, transaction } from "../store/tx.js";
import type { SemanticHit, Vectors } from "./vectors.js";

export interface SearchScope {
  spaceId?: string;
  /** Pages in any of these folders. */
  folderIds?: string[];
  kind?: PagesTable["kind"];
  ownerId?: string;
  updatedAfter?: number;
}

export interface Hit {
  pageId: string;
  versionId: string;
  heading: string | null;
  snippet: Snippet | null;
}
export interface Group {
  hits: Hit[];
  more: boolean;
}

/**
 * Runs search queries. On Postgres they go in a transaction that prefers
 * indexes: for a word most chunks contain, the planner would otherwise read
 * the whole table and work out every row's `tsvector` again, which it takes
 * for cheap and which is about 60 times slower than the index.
 */
export function searching<T>(
  db: Db,
  clock: Clock | undefined,
  fn: (ctx: Ctx) => Promise<T>,
): Promise<T> {
  if (db.dialect !== "pg") return fn(readCtx(db, clock));
  return transaction(
    db,
    async (ctx) => {
      await sql`SET LOCAL enable_seqscan = off`.execute(ctx.q);
      // Where only a table scan is possible its cost now counts as huge, which
      // would make Postgres compile the query first, for longer than it runs.
      await sql`SET LOCAL jit = off`.execute(ctx.q);
      return fn(ctx);
    },
    clock,
  );
}

/** Ids of the pages `actor` can read, within the filters. */
export function scopeIds(ctx: Ctx, actor: Actor, scope: SearchScope) {
  let q = (ctx.q as unknown as Kysely<PermissionTables & { pages: PagesTable }>)
    .selectFrom("pages")
    .select("pages.id")
    .where((eb) => readableWhere(eb as never, actor));
  if (scope.spaceId) q = q.where("pages.space_id", "=", scope.spaceId);
  if (scope.kind) q = q.where("pages.kind", "=", scope.kind);
  if (scope.ownerId) q = q.where("pages.owner_id", "=", scope.ownerId);
  if (scope.updatedAfter !== undefined) q = q.where("pages.updated_at", ">", scope.updatedAfter);
  if (scope.folderIds) {
    q = q.where(
      "pages.id",
      "in",
      ctx.q.selectFrom("folder_items").select("page_id").where("folder_id", "in", scope.folderIds),
    );
  }
  return q;
}

/** The chunks in scope that contain a term. Answered from the index, without reading their text. */
export function termHits(ctx: Ctx, term: QueryTerm, ids: ReturnType<typeof scopeIds>) {
  const matching =
    ctx.dialect === "sqlite"
      ? sql<boolean>`id IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ${fts5Query(term)})`
      : sql<boolean>`to_tsvector('simple', terms) @@ ${tsQuery(term)}::tsquery`;
  return ctx.q
    .selectFrom("search_chunks")
    .select(["id", "page_id", "ordinal"])
    .where(matching)
    .where("page_id", "in", ids as never);
}

/**
 * Chunks whose text is read to rank them: those with the rarest words, the
 * newest pages first, at most `PER_PAGE` of a page so that a long one doesn't
 * push the others out. Only a query of very common words finds more.
 */
const CANDIDATES = 240;
const PER_PAGE = 4;

interface Candidate {
  grp: "title" | "body";
  page_id: string;
  id: number;
  weight: number;
}

/** Title matches in order, and the best body chunks before their text is looked at. */
async function candidates(
  ctx: Ctx,
  o: { query: string; terms: QueryTerm[]; limit: number },
  ids: ReturnType<typeof scopeIds>,
): Promise<Candidate[]> {
  const hits = o.terms.map(
    (term, i) => sql`SELECT ${sql.lit(i)} AS term, h.* FROM (${termHits(ctx, term, ids)}) AS h`,
  );
  const all = sql.lit(o.terms.length);
  /** How many different terms a page has, in the rows where `only` holds. */
  const covered = (only: RawBuilder<unknown>) =>
    sql.join(
      o.terms.map(
        (_, i) =>
          sql`max(CASE WHEN term = ${sql.lit(i)}${only} THEN 1 ELSE 0 END) OVER (PARTITION BY page_id)`,
      ),
      sql` + `,
    );
  const needle = o.query.trim().toLowerCase();
  const starts = (column: string) =>
    sql`substr(lower(${sql.raw(column)}), 1, ${sql.lit([...needle].length)}) = ${needle}`;
  const pages = ctx.q.selectFrom("pages").select(["id", "title", "slug", "updated_at"]);
  // Windows instead of joining `hits` with itself: Postgres guesses the size of
  // such a join wrongly and takes seconds over common words.
  const { rows } = await sql<Candidate>`
    WITH hits AS MATERIALIZED (${sql.join(hits, sql` UNION ALL `)}),
    terms AS (
      SELECT term, ln(1.0 + (SELECT count(*) FROM (${ids}) AS scope) * 1.0 / count(DISTINCT page_id)) AS weight
      FROM hits GROUP BY term
    ),
    marked AS (
      SELECT term, id, page_id, ordinal, ${covered(sql``)} AS found,
        ${covered(sql` AND ordinal = 0`)} AS titled
      FROM hits
    ),
    title_rows AS (
      SELECT p.id AS page_id, row_number() OVER (ORDER BY
        CASE WHEN lower(p.title) = ${needle} THEN 0
             WHEN ${starts("p.title")} OR ${starts("p.slug")} THEN 1 ELSE 2 END,
        p.updated_at DESC, p.id) AS place
      FROM (SELECT DISTINCT page_id FROM marked WHERE titled = ${all}) AS t
        JOIN (${pages}) AS p ON p.id = t.page_id
    ),
    chunks AS (
      SELECT m.id, m.page_id, m.ordinal, sum(t.weight) AS weight
      FROM marked m JOIN terms t ON t.term = m.term
      WHERE m.found = ${all} AND m.titled < ${all} AND m.ordinal > 0
      GROUP BY m.id, m.page_id, m.ordinal
    ),
    body_rows AS (
      SELECT c.id, c.page_id, c.weight
      FROM (SELECT chunks.*, row_number() OVER (PARTITION BY page_id ORDER BY weight DESC, ordinal) AS place
            FROM chunks) AS c
        JOIN (${pages}) AS p ON p.id = c.page_id
      WHERE c.place <= ${sql.lit(PER_PAGE)}
      ORDER BY c.weight DESC, p.updated_at DESC, c.page_id, c.place LIMIT ${sql.lit(CANDIDATES)}
    )
    SELECT 'title' AS grp, page_id, 0 AS id, CAST(-place AS double precision) AS weight
      FROM title_rows WHERE place <= ${sql.lit(o.limit + 1)}
    UNION ALL
    SELECT 'body' AS grp, page_id, id, CAST(weight AS double precision) AS weight FROM body_rows`.execute(
    ctx.q,
  );
  return rows;
}

/** A chunk of this many characters counts as average; a shorter one with the same words ranks higher. */
const AVERAGE = 800;

/** How much a chunk is about the query: BM25 (k1 = 1.2, b = 0.75) with each term's `rarity`. */
function strength(chunk: SearchChunk, terms: QueryTerm[], rarity: number[]): number {
  const text = ` ${chunk.terms}`;
  const norm = 0.3 + (0.9 * chunk.text.length) / AVERAGE;
  return terms.reduce((sum, term, i) => {
    const times = text.split(` ${term.tokens.join(" ")}`).length - 1;
    return sum + ((rarity[i] as number) * times) / (times + norm);
  }, 0);
}

type SearchChunk = Selectable<SearchChunksTable>;

export async function searchPages(
  ctx: Ctx,
  actor: Actor,
  o: { query: string; terms: QueryTerm[]; scope: SearchScope; limit: number },
): Promise<{ title: Group; body: Group }> {
  const none: Group = { hits: [], more: false };
  if (o.terms.length === 0) return { title: none, body: none };
  const found = await candidates(ctx, o, scopeIds(ctx, actor, o.scope));
  const titles = found.filter((c) => c.grp === "title").sort((a, b) => b.weight - a.weight);
  const title = {
    hits: await titleHits(
      ctx,
      titles.slice(0, o.limit).map((c) => c.page_id),
    ),
    more: titles.length > o.limit,
  };
  const picked = found.filter((c) => c.grp === "body");
  if (picked.length === 0) return { title, body: none };

  const chunks = await ctx.q
    .selectFrom("search_chunks")
    .selectAll()
    .where(
      "id",
      "in",
      picked.map((c) => Number(c.id)),
    )
    .execute();
  const place = new Map(picked.map((c, i) => [Number(c.id), i]));
  // Rarity again, among the candidates: enough to tell a chunk's words apart.
  const rarity = o.terms.map((term) => {
    const n = chunks.filter((c) => ` ${c.terms}`.includes(` ${term.tokens.join(" ")}`)).length;
    return Math.log(1 + chunks.length / Math.max(1, n));
  });
  const ranked = chunks
    .map((chunk) => ({
      chunk,
      score: strength(chunk, o.terms, rarity),
      place: place.get(Number(chunk.id)) ?? 0,
    }))
    .sort((a, b) => b.score - a.score || a.place - b.place);
  const best = new Map<string, SearchChunk>();
  for (const r of ranked) if (!best.has(r.chunk.page_id)) best.set(r.chunk.page_id, r.chunk);
  const hits = [...best.values()].slice(0, o.limit).map((c) => ({
    pageId: c.page_id,
    versionId: c.version_id,
    heading: c.heading,
    snippet: c.text ? searchSnippet(c.text, o.terms) : null,
  }));
  return { title, body: { hits, more: best.size > o.limit || picked.length === CANDIDATES } };
}

async function titleHits(ctx: Ctx, pageIds: string[]): Promise<Hit[]> {
  if (pageIds.length === 0) return [];
  const rows = await ctx.q
    .selectFrom("search_pages")
    .select(["page_id", "version_id"])
    .where("page_id", "in", pageIds)
    .execute();
  const version = new Map(rows.map((r) => [r.page_id, r.version_id]));
  return pageIds.flatMap((id) => {
    const versionId = version.get(id);
    return versionId ? [{ pageId: id, versionId, heading: null, snippet: null }] : [];
  });
}

/** Pages in scope that mean something close to the query. Empty when the provider doesn't answer. */
export async function similarPages(
  ctx: Ctx,
  actor: Actor,
  vectors: Vectors,
  o: { query: string; scope: SearchScope },
): Promise<SemanticHit[]> {
  try {
    const ids = await scopeIds(ctx, actor, o.scope).execute();
    return await vectors.search(ctx, o.query, new Set(ids.map((r) => r.id)));
  } catch {
    return []; // keyword results are there; the indexer logs what is wrong
  }
}

/** The sections semantic hits point at, shown from their start. */
export async function sectionHits(ctx: Ctx, found: SemanticHit[]): Promise<Hit[]> {
  const out: Hit[] = [];
  for (const h of found) {
    const c = await ctx.q
      .selectFrom("search_chunks")
      .select(["version_id", "heading", "text"])
      .where("page_id", "=", h.pageId)
      .where("ordinal", "=", h.ordinal)
      .executeTakeFirst();
    if (!c) continue; // indexed again since
    const snippet = c.text ? searchSnippet(c.text, []) : null;
    out.push({ pageId: h.pageId, versionId: c.version_id, heading: c.heading, snippet });
  }
  return out;
}
