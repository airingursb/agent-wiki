/**
 * Hard-deleting soft-deleted pages once their 30 days are up (§18.4, §7.8).
 *
 * A purged page takes every row that names it, or names one of its versions
 * or comments, with it: the foreign keys (no ON DELETE CASCADE anywhere) would
 * refuse the page row otherwise. Blobs stay until a later GC (§6.2): nothing
 * here touches `blobs`. Rows of other pages are never touched, except the
 * search index's `page_refs` rows that point at a purged page, which would
 * otherwise block the delete; the indexer only writes refs to pages that exist.
 *
 * Events about a purged page stay until their own 90 days are up: they have no
 * foreign key, and every reader of them checks the page first (hard rule 9),
 * which a missing page fails.
 */
import type { Db } from "../db/connect.js";
import type { Ctx } from "../store/context.js";
import { type Clock, transaction } from "../store/tx.js";

/** Pages, and how many purged pages' rows of each table went with them. */
export interface PurgeCounts {
  pages: number;
  versions: number;
  comments: number;
}

export interface PurgeBatchOptions {
  db: Db;
  clock: Clock;
  /** Pages deleted at or before this are purged. */
  cutoff: number;
  limit: number;
  /** Pages not to pick again this run (they failed on their own). */
  skip: ReadonlySet<string>;
  /** Throws once the run is aborted; called inside the transaction. */
  checkAbort: () => void;
  /** Test hook, inside the transaction: after the pick, and after the deletes. */
  duringBatch?: (stage: "picked" | "deleted") => void | Promise<void>;
}

/** What one batch did: pages picked, rows deleted, pages that failed alone. */
export interface PurgeBatchResult extends PurgeCounts {
  picked: number;
  failed: string[];
  /** Error kinds of the failed pages (a code or class name, never a message). */
  errors: string[];
}

const n = (r: { numDeletedRows: bigint }) => Number(r.numDeletedRows);
const NONE: PurgeCounts = { pages: 0, versions: 0, comments: 0 };

/**
 * Purges up to `limit` pages deleted at or before `cutoff`, in one
 * transaction. If that transaction fails for any reason other than an abort,
 * each picked page is retried in its own transaction, and those that still
 * fail are returned in `failed` so the caller skips them; one page that can't
 * be deleted (an unexpected foreign key, a table added later) never blocks the
 * others.
 */
export async function purgePageBatch(o: PurgeBatchOptions): Promise<PurgeBatchResult> {
  let picked: string[] = [];
  try {
    const counts = await purgeIn(o, (ids) => {
      picked = ids;
    });
    return { ...counts, picked: picked.length, failed: [], errors: [] };
  } catch (err) {
    if (picked.length === 0) throw err;
    o.checkAbort(); // an abort is not a failed page
    const total = { ...NONE };
    const failed: string[] = [];
    const errors: string[] = [];
    for (const id of picked) {
      try {
        const c = await purgeIn({ ...o, limit: 1, only: id });
        total.pages += c.pages;
        total.versions += c.versions;
        total.comments += c.comments;
      } catch (e) {
        o.checkAbort();
        failed.push(id);
        errors.push(errorKind(e));
      }
    }
    return { ...total, picked: picked.length, failed, errors };
  }
}

/**
 * One transaction: pick, then delete. On Postgres the picked pages are
 * locked (`FOR UPDATE SKIP LOCKED`) with their condition re-checked, so a
 * concurrent restore either commits first (and the page is not picked) or
 * holds its row lock (and the page is skipped this run). The abort signal is
 * checked before the pick, between pick and delete, and after the deletes,
 * so an abort at any point rolls the whole batch back.
 */
function purgeIn(
  o: PurgeBatchOptions & { only?: string },
  onPicked?: (ids: string[]) => void,
): Promise<PurgeCounts> {
  return transaction(
    o.db,
    async (tx) => {
      o.checkAbort();
      let pick = tx.q
        .selectFrom("pages")
        .select("id")
        .where("deleted_at", "is not", null)
        .where("deleted_at", "<=", o.cutoff)
        .orderBy("deleted_at")
        .orderBy("id")
        .limit(o.limit);
      if (o.only !== undefined) pick = pick.where("id", "=", o.only);
      if (o.skip.size > 0) pick = pick.where("id", "not in", [...o.skip]);
      if (tx.dialect === "pg") pick = pick.forUpdate().skipLocked();
      const ids = (await pick.execute()).map((r) => r.id);
      onPicked?.(ids);
      if (ids.length === 0) return NONE;
      await o.duringBatch?.("picked");
      o.checkAbort();
      const counts = await purgePages(tx, ids);
      await o.duringBatch?.("deleted");
      o.checkAbort();
      return counts;
    },
    o.clock,
  );
}

/** A code (`SQLITE_CONSTRAINT_FOREIGNKEY`, `23503`) or class name; messages can name rows. */
function errorKind(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code)) return code;
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string" && /^[A-Za-z0-9_]{1,64}$/.test(name)) return name;
  }
  return "unknown";
}

async function purgePages(tx: Ctx, ids: string[]): Promise<PurgeCounts> {
  const q = tx.q;
  const versionIds = q.selectFrom("versions").select("id").where("page_id", "in", ids);
  const commentIds = q.selectFrom("comments").select("id").where("page_id", "in", ids);

  // Search index (derived) first: it names pages and versions.
  await q.deleteFrom("search_chunks").where("page_id", "in", ids).execute();
  await q.deleteFrom("search_pages").where("page_id", "in", ids).execute();
  await q.deleteFrom("page_vectors").where("page_id", "in", ids).execute();
  await q
    .deleteFrom("page_refs")
    .where((eb) => eb.or([eb("page_id", "in", ids), eb("target_id", "in", ids)]))
    .execute();
  await q.deleteFrom("page_links").where("page_id", "in", ids).execute();

  // Review: handoffs name threads and versions; reactions name comments.
  await q.deleteFrom("handoffs").where("page_id", "in", ids).execute();
  await q.deleteFrom("reactions").where("comment_id", "in", commentIds).execute();
  // Replies name their parent; both engines check that at the end of the statement.
  const comments = n(await q.deleteFrom("comments").where("page_id", "in", ids).executeTakeFirst());

  // Access and placement.
  await q.deleteFrom("grants").where("page_id", "in", ids).execute();
  await q.deleteFrom("share_links").where("page_id", "in", ids).execute();
  await q.deleteFrom("access_requests").where("page_id", "in", ids).execute();
  await q.deleteFrom("subscriptions").where("page_id", "in", ids).execute();
  await q.deleteFrom("folder_items").where("page_id", "in", ids).execute();
  await q.deleteFrom("page_aliases").where("page_id", "in", ids).execute();

  // Versions last: their bodies and renditions stay in `blobs`.
  await q.deleteFrom("renditions").where("version_id", "in", versionIds).execute();
  // Assets: gone with the page, except ones other pages' versions still show.
  // Those stay with their owner; readers of those pages keep seeing them.
  await q.deleteFrom("version_exports").where("version_id", "in", versionIds).execute();
  await q.deleteFrom("version_files").where("version_id", "in", versionIds).execute();
  await q.deleteFrom("version_assets").where("version_id", "in", versionIds).execute();
  const shown = q.selectFrom("version_assets").select("asset_id");
  await q.deleteFrom("assets").where("page_id", "in", ids).where("id", "not in", shown).execute();
  await q.updateTable("assets").set({ page_id: null }).where("page_id", "in", ids).execute();
  const versions = n(await q.deleteFrom("versions").where("page_id", "in", ids).executeTakeFirst());
  const pages = n(await q.deleteFrom("pages").where("id", "in", ids).executeTakeFirst());
  return { pages, versions, comments };
}
