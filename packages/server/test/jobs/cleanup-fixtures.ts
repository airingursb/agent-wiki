/** Shared fixtures for the cleanup job tests. */
import { newId } from "@awiki/core";
import { type Ctx, type Db, recordBlob, softDeletePage, transaction } from "../../src/index.js";
import { makePage } from "../store/fixtures.js";
import { type TestClock, uniq } from "../store/harness.js";

export const DAY = 24 * 60 * 60 * 1000;
export const quiet = () => {};

export const count = async (
  db: Db,
  table: string,
  column: string,
  value: string,
): Promise<number> => {
  const row = await db.kysely
    // biome-ignore lint/suspicious/noExplicitAny: a table name from the test
    .selectFrom(table as any)
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    // biome-ignore lint/suspicious/noExplicitAny: a column name from the test
    .where(column as any, "=", value)
    .executeTakeFirstOrThrow();
  return Number(row.n);
};

export const MD = "b".repeat(64);
export const DATA = "c".repeat(64);

/**
 * A page with a row in every table that names a page, a version or a comment,
 * as a published, reviewed, indexed page would have. `linker` links to it.
 */
export async function seedPage(db: Db, clock: TestClock, ownerId: string, otherId: string) {
  const { page, version } = await makePage(db, clock, {
    spaceId: (await personalSpace(db, ownerId)) as string,
    ownerId,
  });
  const linker = await makePage(db, clock, {
    spaceId: (await personalSpace(db, ownerId)) as string,
    ownerId,
  });
  await transaction(
    db,
    async (ctx: Ctx) => {
      const now = ctx.now();
      const q = ctx.q;
      await recordBlob(ctx, MD, 5);
      await recordBlob(ctx, DATA, 5);
      await q
        .insertInto("renditions")
        .values({
          version_id: version.id,
          renderer: "test",
          title: null,
          markdown_sha256: MD,
          data_sha256: DATA,
          checks: "[]",
          created_at: now,
        })
        .execute();
      const asset = newId("asset");
      await q
        .insertInto("assets")
        .values({
          id: asset,
          sha256: DATA,
          size: 5,
          mime: "image/png",
          filename: null,
          alt: null,
          owner_id: ownerId,
          space_id: page.space_id,
          page_id: page.id,
          created_at: now,
          deleted_at: null,
        })
        .execute();
      await q
        .insertInto("version_assets")
        .values({ version_id: version.id, asset_id: asset })
        .execute();
      const root = newId("comment");
      const reply = newId("comment");
      await q
        .insertInto("comments")
        .values([
          {
            id: root,
            page_id: page.id,
            thread_id: root,
            parent_id: null,
            author_id: otherId,
            token_id: null,
            body: "root",
            anchor: null,
            anchor_version_id: version.id,
            state: "open",
            resolved_by: null,
            resolved_note: null,
            resolved_at: null,
            created_at: now,
            edited_at: null,
            deleted_at: null,
          },
        ])
        .execute();
      await q
        .insertInto("comments")
        .values({
          id: reply,
          page_id: page.id,
          thread_id: root,
          parent_id: root,
          author_id: ownerId,
          token_id: null,
          body: "reply",
          anchor: null,
          anchor_version_id: null,
          state: null,
          resolved_by: null,
          resolved_note: null,
          resolved_at: null,
          created_at: now,
          edited_at: null,
          deleted_at: null,
        })
        .execute();
      await q
        .insertInto("reactions")
        .values({ comment_id: reply, user_id: otherId, name: "+1", created_at: now })
        .execute();
      await q
        .insertInto("handoffs")
        .values({
          id: newId("handoff"),
          page_id: page.id,
          thread_id: root,
          requested_by: otherId,
          target_user_id: ownerId,
          target_session: null,
          state: "pending",
          note: null,
          agent_note: null,
          claimed_by_token: null,
          claimed_session: null,
          lease_until: null,
          result_version_id: version.id,
          created_at: now,
          updated_at: now,
          expires_at: now + 7 * DAY,
        })
        .execute();
      await q
        .insertInto("grants")
        .values({
          page_id: page.id,
          user_id: otherId,
          scope: "read",
          granted_by: ownerId,
          created_at: now,
        })
        .execute();
      await q
        .insertInto("share_links")
        .values({
          id: newId("share_link"),
          page_id: page.id,
          secret_hash: uniq("hash"),
          scope: "read",
          max_uses: 1,
          uses: 1,
          note: null,
          created_by: ownerId,
          created_at: now,
          expires_at: now + 7 * DAY,
          last_used_at: now,
          revoked_at: null,
        })
        .execute();
      await q
        .insertInto("access_requests")
        .values({
          id: newId("access_request"),
          page_id: page.id,
          requester_id: otherId,
          scope: "edit",
          message: "please",
          state: "pending",
          decided_scope: null,
          decided_by: null,
          decided_at: null,
          created_at: now,
        })
        .execute();
      await q
        .insertInto("subscriptions")
        .values({ user_id: otherId, page_id: page.id, created_at: now })
        .execute();
      const folder = newId("folder");
      await q
        .insertInto("folders")
        .values({
          id: folder,
          space_id: page.space_id,
          parent_id: null,
          name: uniq("f"),
          depth: 1,
          created_by: ownerId,
          created_at: now,
        })
        .execute();
      await q
        .insertInto("folder_items")
        .values({ folder_id: folder, page_id: page.id, added_by: ownerId, added_at: now })
        .execute();
      await q
        .insertInto("page_aliases")
        .values({ space_id: page.space_id, slug: uniq("old"), page_id: page.id, created_at: now })
        .execute();
      await q
        .insertInto("search_pages")
        .values({
          page_id: page.id,
          version_id: version.id,
          slug: page.slug,
          indexer: "test",
          indexed_at: now,
        })
        .execute();
      await q
        .insertInto("search_chunks")
        .values({
          page_id: page.id,
          version_id: version.id,
          ordinal: 0,
          heading: null,
          text: "A page",
          terms: "a page",
        })
        .execute();
      await q
        .insertInto("page_vectors")
        .values({
          page_id: page.id,
          version_id: version.id,
          model: "m/2",
          indexer: "test",
          dims: 2,
          hashes: "[]",
          vectors: new Uint8Array([1, 2]),
          created_at: now,
        })
        .execute();
      await q
        .insertInto("page_refs")
        .values([
          { page_id: linker.page.id, target_id: page.id },
          { page_id: page.id, target_id: linker.page.id },
        ])
        .execute();
      await q
        .insertInto("page_links")
        .values({
          page_id: page.id,
          url: "https://example.com/1",
          rel: "issue",
          position: 0,
          created_by: ownerId,
          created_at: now,
        })
        .execute();
    },
    clock,
  );
  return { page, version, linker: linker.page };
}

export async function personalSpace(db: Db, userId: string): Promise<string | undefined> {
  const row = await db.kysely
    .selectFrom("spaces")
    .select("id")
    .where("owner_id", "=", userId)
    .where("kind", "=", "personal")
    .executeTakeFirst();
  return row?.id;
}

/** Every row that names the page, by table. */
export async function rowsOf(db: Db, pageId: string, versionId: string) {
  return {
    pages: await count(db, "pages", "id", pageId),
    versions: await count(db, "versions", "page_id", pageId),
    renditions: await count(db, "renditions", "version_id", versionId),
    assets: await count(db, "assets", "page_id", pageId),
    version_assets: await count(db, "version_assets", "version_id", versionId),
    comments: await count(db, "comments", "page_id", pageId),
    handoffs: await count(db, "handoffs", "page_id", pageId),
    grants: await count(db, "grants", "page_id", pageId),
    share_links: await count(db, "share_links", "page_id", pageId),
    access_requests: await count(db, "access_requests", "page_id", pageId),
    subscriptions: await count(db, "subscriptions", "page_id", pageId),
    folder_items: await count(db, "folder_items", "page_id", pageId),
    page_aliases: await count(db, "page_aliases", "page_id", pageId),
    search_pages: await count(db, "search_pages", "page_id", pageId),
    search_chunks: await count(db, "search_chunks", "page_id", pageId),
    page_vectors: await count(db, "page_vectors", "page_id", pageId),
    page_refs_from: await count(db, "page_refs", "page_id", pageId),
    page_refs_to: await count(db, "page_refs", "target_id", pageId),
    page_links: await count(db, "page_links", "page_id", pageId),
  };
}

export async function softDelete(db: Db, clock: TestClock, pageId: string) {
  return transaction(
    db,
    async (ctx) => {
      const page = await ctx.q
        .selectFrom("pages")
        .selectAll()
        .where("id", "=", pageId)
        .executeTakeFirstOrThrow();
      return softDeletePage(ctx, page);
    },
    clock,
  );
}

export async function blobCount(db: Db): Promise<number> {
  const r = await db.kysely
    .selectFrom("blobs")
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

export async function insertKey(db: Db, clock: TestClock, actorId: string) {
  const key = uniq("k");
  const now = clock.now();
  await db.kysely
    .insertInto("idempotency_keys")
    .values({
      actor_id: actorId,
      key,
      method: "POST",
      route: "/pages",
      request_sha256: "x",
      status: 201,
      response: "{}",
      created_at: now,
      expires_at: now + 7 * DAY,
    })
    .execute();
  return key;
}

export const keyExists = async (db: Db, key: string) =>
  (await count(db, "idempotency_keys", "key", key)) > 0;
