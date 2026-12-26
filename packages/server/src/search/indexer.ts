/**
 * Keeps the search index in step with the pages (§13.2, D39). There is no
 * queue: a page needs indexing when `search_pages` doesn't match its live
 * version, slug or this indexer's revision, so one query finds what a publish,
 * a rename, an upgrade or a crash left to do. Writes wake it; `start` also
 * looks once a minute, for pages another server process wrote.
 *
 * The index holds text of pages of every visibility. Nothing here decides who
 * sees it: every query filters by `readableWhere` (hard rule 6).
 */
import { renderPage } from "@awiki/core";
import type { Insertable } from "kysely";
import type { BlobStore } from "../blobs/index.js";
import type { Db } from "../db/connect.js";
import type { PagesTable, SearchChunksTable, VersionsTable } from "../db/schema.js";
import { readRendition } from "../rendition.js";
import type { Ctx } from "../store/context.js";
import { findPageBySlug, getPage } from "../store/pages.js";
import { getRenditionRow } from "../store/renditions.js";
import { getSpaceByName } from "../store/spaces.js";
import { type Clock, readCtx, transaction } from "../store/tx.js";
import { getVersion } from "../store/versions.js";
import { INDEXER, indexRows } from "./index-rows.js";
import type { Vectors } from "./vectors.js";

const BATCH = 20;
const INSERT_ROWS = 100;
/** A page that failed (its body can't be read) is tried again after this long. */
const RETRY_MS = 60_000;
/** Links from one page that are followed. */
const MAX_REFS = 200;

export class SearchIndexer {
  private running: Promise<void> | null = null;
  private again = false;
  private closed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Page id → when to try it again. */
  private failed = new Map<string, number>();
  /** After a failure of the embeddings server, when to ask it again. */
  private vectorsAt = 0;

  constructor(
    private readonly deps: { db: Db; blobs: BlobStore; clock?: Clock; vectors?: Vectors },
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Indexes what is stale, soon and in the background. */
  wake(): void {
    if (this.closed) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.pass()
      .catch((err) => {
        if (!this.closed) this.log(`search index: ${(err as Error).message}`);
      })
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.wake();
        }
      });
  }

  /** Resolves when everything written so far is indexed (or has failed). */
  async idle(): Promise<void> {
    this.wake();
    while (this.running) await this.running;
  }

  start(everyMs = 60_000): void {
    this.wake();
    this.timer = setInterval(() => this.wake(), everyMs);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  private async pass(): Promise<void> {
    while (!this.closed) {
      const pages = await this.stale();
      if (pages.length === 0) return this.embed();
      for (const page of pages) {
        if (this.closed) return;
        try {
          await this.index(page);
          this.failed.delete(page.id);
        } catch (err) {
          this.failed.set(page.id, Date.now() + RETRY_MS);
          if (!this.closed) this.log(`search index: ${page.id}: ${(err as Error).message}`);
        }
        // Rendering a large page is a long step; let requests in between.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  /** Vectors for what is indexed, when the operator configured a provider (D41). */
  private async embed(): Promise<void> {
    const { vectors } = this.deps;
    if (!vectors || Date.now() < this.vectorsAt) return;
    while (!this.closed && !this.again) {
      const pages = await vectors.stale([]);
      if (pages.length === 0) return;
      for (const page of pages) {
        if (this.closed || this.again) return; // new text first; this goes on after it
        try {
          await vectors.index(page);
        } catch (err) {
          this.vectorsAt = Date.now() + RETRY_MS;
          if (!this.closed) this.log(`embeddings: ${(err as Error).message}; trying again later`);
          return;
        }
      }
    }
  }

  private stale(): Promise<PagesTable[]> {
    const now = Date.now();
    for (const [id, at] of this.failed) if (at <= now) this.failed.delete(id);
    let q = this.deps.db.kysely
      .selectFrom("pages")
      .leftJoin("search_pages", "search_pages.page_id", "pages.id")
      .selectAll("pages")
      .where("pages.deleted_at", "is", null)
      .where("pages.live_version_id", "is not", null)
      .where((eb) =>
        eb.or([
          eb("search_pages.page_id", "is", null),
          eb("search_pages.version_id", "!=", eb.ref("pages.live_version_id")),
          eb("search_pages.slug", "!=", eb.ref("pages.slug")),
          eb("search_pages.indexer", "!=", INDEXER),
        ]),
      );
    if (this.failed.size > 0) q = q.where("pages.id", "not in", [...this.failed.keys()]);
    return q.orderBy("pages.updated_at", "desc").limit(BATCH).execute() as Promise<PagesTable[]>;
  }

  private async index(page: PagesTable): Promise<void> {
    const { db, clock } = this.deps;
    const version = await getVersion(readCtx(db, clock), page.live_version_id as string);
    if (!version) return;
    // An app's text comes from the render job; until then only its title is found.
    const unread =
      version.kind === "app" && !(await getRenditionRow(readCtx(db, clock), version.id));
    const markdown = await this.text(version);
    const built = indexRows(version.title, page.slug, markdown);
    const rows: Insertable<SearchChunksTable>[] = built.rows.map((r) => ({
      page_id: page.id,
      version_id: version.id,
      ...r,
    }));
    const { refs } = built;
    await transaction(
      db,
      async (tx) => {
        const now = await getPage(tx, page.id);
        // Published again meanwhile: the next pass takes the newer version.
        if (now?.live_version_id !== version.id || now.slug !== page.slug) return;
        // The app's text came while this ran: the render job wakes us for it.
        if (unread && (await getRenditionRow(tx, version.id))) return;
        const state = { version_id: version.id, slug: page.slug, indexer: INDEXER };
        // First, because its row lock keeps two processes from indexing one page at once.
        await tx.q
          .insertInto("search_pages")
          .values({ page_id: page.id, ...state, indexed_at: tx.now() })
          .onConflict((oc) => oc.column("page_id").doUpdateSet({ ...state, indexed_at: tx.now() }))
          .execute();
        await tx.q.deleteFrom("search_chunks").where("page_id", "=", page.id).execute();
        for (let i = 0; i < rows.length; i += INSERT_ROWS) {
          await tx.q
            .insertInto("search_chunks")
            .values(rows.slice(i, i + INSERT_ROWS))
            .execute();
        }
        await this.writeRefs(tx, page.id, refs);
      },
      clock,
    );
  }

  private async text(version: VersionsTable): Promise<string> {
    const { db, blobs, clock } = this.deps;
    if (version.kind === "app")
      return (await readRendition(readCtx(db, clock), blobs, version, this.log)).markdown;
    const bytes = await blobs.get(version.body_sha256);
    if (!bytes) throw new Error("the body is missing from the blob store");
    return renderPage(version.kind, new TextDecoder().decode(bytes)).markdown;
  }

  /** Links to pages that exist. Whether a reader may see the target is asked when they look. */
  private async writeRefs(
    tx: Ctx,
    pageId: string,
    refs: { ids: string[]; addresses: string[] },
  ): Promise<void> {
    const targets = new Set<string>();
    const ids = refs.ids.slice(0, MAX_REFS);
    if (ids.length > 0) {
      const found = await tx.q.selectFrom("pages").select("id").where("id", "in", ids).execute();
      for (const p of found) targets.add(p.id);
    }
    for (const address of refs.addresses.slice(0, MAX_REFS)) {
      const [space, slug] = address.split("/") as [string, string];
      const row = await getSpaceByName(tx, space);
      const found = row ? await findPageBySlug(tx, row.id, slug) : null;
      if (found) targets.add(found.page.id);
    }
    targets.delete(pageId);
    await tx.q.deleteFrom("page_refs").where("page_id", "=", pageId).execute();
    if (targets.size > 0) {
      await tx.q
        .insertInto("page_refs")
        .values([...targets].map((target_id) => ({ page_id: pageId, target_id })))
        .execute();
    }
  }
}
