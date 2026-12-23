/**
 * Semantic search and similarity (§13.3, §13.4, D41): keeps `page_vectors` in
 * step with the chunks, holds them in memory, and compares. Which pages may be
 * compared is the caller's scope (D39); nothing here decides access.
 */
import { createHash } from "node:crypto";
import type { Db } from "../db/connect.js";
import type { Ctx } from "../store/context.js";
import { type Clock, readCtx } from "../store/tx.js";
import { dot, type Embedder, length, type Vector } from "./embedder.js";

const INDEX_TIMEOUT_MS = 60_000;
/** A search waits for its query's vector no longer than this. */
const QUERY_TIMEOUT_MS = 3_000;
const QUERY_CACHE = 200;
/** Results further than this below the best one are left out. */
const NEAR_BEST = 0.8;
const BATCH = 20;

interface PageEntry {
  /** `version_id` and `created_at` of the row this came from. */
  stamp: string;
  chunks: { v: Vector; len: number }[];
  /** The chunks' mean direction, for comparing whole pages. */
  mean: Float32Array;
}

export interface SemanticHit {
  pageId: string;
  /** Chunk ordinal of the most similar section. */
  ordinal: number;
  score: number;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function meanOf(chunks: PageEntry["chunks"], dims: number): Float32Array {
  const out = new Float32Array(dims);
  for (const c of chunks) {
    if (c.len === 0) continue;
    for (let i = 0; i < dims; i++) (out[i] as number) += (c.v[i] as number) / c.len;
  }
  let len = 0;
  for (const x of out) len += x * x;
  len = Math.sqrt(len) || 1;
  return out.map((x) => x / len);
}

export class Vectors {
  private pages = new Map<string, PageEntry>();
  private queries = new Map<string, Promise<Vector>>();

  constructor(
    private readonly deps: { db: Db; clock?: Clock },
    readonly embedder: Embedder,
  ) {}

  /** Pages whose chunks have no vectors of this model yet, newest first. */
  stale(skip: readonly string[]) {
    const { model } = this.embedder;
    let q = this.deps.db.kysely
      .selectFrom("search_pages")
      .innerJoin("pages", "pages.id", "search_pages.page_id")
      .leftJoin("page_vectors", "page_vectors.page_id", "search_pages.page_id")
      .select(["search_pages.page_id", "search_pages.version_id", "search_pages.indexer"])
      .where("pages.deleted_at", "is", null)
      .where((eb) =>
        eb.or([
          eb("page_vectors.page_id", "is", null),
          eb("page_vectors.version_id", "!=", eb.ref("search_pages.version_id")),
          eb("page_vectors.indexer", "!=", eb.ref("search_pages.indexer")),
          eb("page_vectors.model", "!=", model),
        ]),
      );
    if (skip.length) q = q.where("search_pages.page_id", "not in", [...skip]);
    return q.orderBy("pages.updated_at", "desc").limit(BATCH).execute();
  }

  /** Embeds one page's chunks, sending only those whose text is new. */
  async index(page: { page_id: string; version_id: string; indexer: string }): Promise<void> {
    const ctx = readCtx(this.deps.db, this.deps.clock);
    const { model } = this.embedder;
    const chunks = await ctx.q
      .selectFrom("search_chunks")
      .select(["heading", "text"])
      .where("page_id", "=", page.page_id)
      .where("version_id", "=", page.version_id)
      .where("ordinal", ">", 0)
      .orderBy("ordinal")
      .execute();
    const texts = chunks.map((c) => [c.heading, c.text].filter(Boolean).join("\n"));
    const hashes = texts.map(hash);
    const old = await ctx.q
      .selectFrom("page_vectors")
      .selectAll()
      .where("page_id", "=", page.page_id)
      .executeTakeFirst();
    const known = new Map<string, Vector>();
    if (old && old.model === model) {
      const all = bytesOf(old.vectors);
      (JSON.parse(old.hashes) as string[]).forEach((h, i) => {
        known.set(h, all.slice(i * old.dims, (i + 1) * old.dims));
      });
    }
    const missing = [...new Set(hashes)].filter((h) => !known.has(h));
    const fresh = await this.embedder.embed(
      missing.map((h) => texts[hashes.indexOf(h)] as string),
      INDEX_TIMEOUT_MS,
    );
    for (const [i, h] of missing.entries()) known.set(h, fresh[i] as Vector);
    const vectors = hashes.map((h) => known.get(h) as Vector);
    const dims = vectors[0]?.length ?? old?.dims ?? 1;
    if (vectors.some((v) => v.length !== dims)) throw new Error("vectors of different lengths");
    const joined = Buffer.alloc(vectors.length * dims);
    for (const [i, v] of vectors.entries()) {
      joined.set(new Uint8Array(v.buffer, v.byteOffset, dims), i * dims);
    }
    const row = {
      version_id: page.version_id,
      model,
      indexer: page.indexer,
      dims,
      hashes: JSON.stringify(hashes),
      vectors: joined,
      created_at: ctx.now(),
    };
    await ctx.q
      .insertInto("page_vectors")
      .values({ page_id: page.page_id, ...row })
      .onConflict((oc) => oc.column("page_id").doUpdateSet(row))
      .execute();
  }

  /** Brings the in-memory copy in step with the table, whichever process wrote it. */
  private async refresh(ctx: Ctx): Promise<void> {
    const { model } = this.embedder;
    // Only vectors of the chunks that are indexed now: results point at those.
    const rows = await ctx.q
      .selectFrom("page_vectors")
      .innerJoin("search_pages", (j) =>
        j
          .onRef("search_pages.page_id", "=", "page_vectors.page_id")
          .onRef("search_pages.version_id", "=", "page_vectors.version_id")
          .onRef("search_pages.indexer", "=", "page_vectors.indexer"),
      )
      .select(["page_vectors.page_id", "page_vectors.version_id", "page_vectors.created_at"])
      .where("page_vectors.model", "=", model)
      .execute();
    const stamps = new Map(rows.map((r) => [r.page_id, `${r.version_id}/${r.created_at}`]));
    for (const id of this.pages.keys()) if (!stamps.has(id)) this.pages.delete(id);
    const wanted = [...stamps].filter(([id, s]) => this.pages.get(id)?.stamp !== s);
    for (let i = 0; i < wanted.length; i += 200) {
      const ids = wanted.slice(i, i + 200).map(([id]) => id);
      const full = await ctx.q
        .selectFrom("page_vectors")
        .selectAll()
        .where("page_id", "in", ids)
        .where("model", "=", model)
        .execute();
      for (const r of full) {
        const all = bytesOf(r.vectors);
        const chunks = Array.from({ length: Math.floor(all.length / r.dims) }, (_, k) => {
          const v = all.subarray(k * r.dims, (k + 1) * r.dims);
          return { v, len: length(v) };
        });
        const stamp = `${r.version_id}/${r.created_at}`;
        this.pages.set(r.page_id, { stamp, chunks, mean: meanOf(chunks, r.dims) });
      }
    }
  }

  private queryVector(text: string): Promise<Vector> {
    const known = this.queries.get(text);
    if (known) return known;
    const v = this.embedder.embed([text], QUERY_TIMEOUT_MS).then(([x]) => x as Vector);
    v.catch(() => this.queries.delete(text));
    this.queries.set(text, v);
    if (this.queries.size > QUERY_CACHE) {
      this.queries.delete(this.queries.keys().next().value as string);
    }
    return v;
  }

  /** The pages of `scope` most similar to `query`, best first, each with its closest section. */
  async search(ctx: Ctx, query: string, scope: ReadonlySet<string>): Promise<SemanticHit[]> {
    const q = await this.queryVector(query);
    await this.refresh(ctx);
    const len = length(q);
    const out: SemanticHit[] = [];
    for (const [pageId, page] of this.pages) {
      if (!scope.has(pageId)) continue;
      let best: SemanticHit | null = null;
      page.chunks.forEach((c, i) => {
        if (c.v.length !== q.length || c.len === 0 || len === 0) return;
        const score = dot(q, c.v) / (len * c.len);
        if (score > (best?.score ?? this.embedder.config.min))
          best = { pageId, ordinal: i + 1, score };
      });
      if (best) out.push(best);
    }
    out.sort((a, b) => b.score - a.score || (a.pageId < b.pageId ? -1 : 1));
    const floor = (out[0]?.score ?? 0) * NEAR_BEST;
    return out.filter((h) => h.score >= floor);
  }

  /** How alike `pageId` and each page of `scope` are as a whole, those above `min` only. */
  async alike(ctx: Ctx, pageId: string, scope: ReadonlySet<string>, min: number) {
    await this.refresh(ctx);
    const mine = this.pages.get(pageId);
    const out: { pageId: string; score: number }[] = [];
    if (!mine || mine.chunks.length === 0) return out;
    for (const [id, page] of this.pages) {
      if (id === pageId || !scope.has(id) || page.mean.length !== mine.mean.length) continue;
      if (page.chunks.length === 0) continue;
      let score = 0;
      for (let i = 0; i < mine.mean.length; i++)
        score += (mine.mean[i] as number) * (page.mean[i] as number);
      if (score >= min) out.push({ pageId: id, score });
    }
    return out;
  }
}

/** The driver's Buffer as signed bytes, copied out of its pool. */
const bytesOf = (b: Uint8Array): Int8Array => new Int8Array(Uint8Array.from(b).buffer);
