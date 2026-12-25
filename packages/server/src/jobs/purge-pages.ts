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

const n = (r: { numDeletedRows: bigint }) => Number(r.numDeletedRows);

/**
 * Purges up to `limit` pages deleted at or before `cutoff`, in one
 * transaction. On Postgres the pages are locked first, so a concurrent restore
 * either commits before (and the page is skipped) or waits for the purge.
 */
export function purgePageBatch(
  db: Db,
  clock: Clock,
  cutoff: number,
  limit: number,
  beforeWrite: () => void,
): Promise<PurgeCounts> {
  return transaction(
    db,
    async (tx) => {
      beforeWrite();
      let pick = tx.q
        .selectFrom("pages")
        .select("id")
        .where("deleted_at", "is not", null)
        .where("deleted_at", "<=", cutoff)
        .orderBy("deleted_at")
        .orderBy("id")
        .limit(limit);
      if (tx.dialect === "pg") pick = pick.forUpdate().skipLocked();
      const ids = (await pick.execute()).map((r) => r.id);
      if (ids.length === 0) return { pages: 0, versions: 0, comments: 0 };
      return purgePages(tx, ids);
    },
    clock,
  );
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
  await q.deleteFrom("subscriptions").where("page_id", "in", ids).execute();
  await q.deleteFrom("folder_items").where("page_id", "in", ids).execute();
  await q.deleteFrom("page_aliases").where("page_id", "in", ids).execute();

  // Versions last: their bodies and renditions stay in `blobs`.
  await q.deleteFrom("renditions").where("version_id", "in", versionIds).execute();
  const versions = n(await q.deleteFrom("versions").where("page_id", "in", ids).executeTakeFirst());
  const pages = n(await q.deleteFrom("pages").where("id", "in", ids).executeTakeFirst());
  return { pages, versions, comments };
}
