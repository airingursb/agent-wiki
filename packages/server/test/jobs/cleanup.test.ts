import { newId } from "@awiki/core";
import { describe, expect, it } from "vitest";
import {
  CLEANUP_JOB,
  CleanupScheduler,
  type Ctx,
  cleanupHandler,
  cleanupKey,
  type Db,
  enqueueJob,
  getJobByKey,
  JobWorker,
  jobHandlers,
  RETENTION,
  readCtx,
  recordBlob,
  restorePage,
  runCleanup,
  scheduleCleanup,
  softDeletePage,
  transaction,
} from "../../src/index.js";
import { makePage, makeUser } from "../store/fixtures.js";
import { ENGINES, type TestClock, uniq, useDb } from "../store/harness.js";

const DAY = 24 * 60 * 60 * 1000;
const quiet = () => {};

const count = async (db: Db, table: string, column: string, value: string): Promise<number> => {
  const row = await db.kysely
    // biome-ignore lint/suspicious/noExplicitAny: a table name from the test
    .selectFrom(table as any)
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    // biome-ignore lint/suspicious/noExplicitAny: a column name from the test
    .where(column as any, "=", value)
    .executeTakeFirstOrThrow();
  return Number(row.n);
};

const MD = "b".repeat(64);
const DATA = "c".repeat(64);

/**
 * A page with a row in every table that names a page, a version or a comment,
 * as a published, reviewed, indexed page would have. `linker` links to it.
 */
async function seedPage(db: Db, clock: TestClock, ownerId: string, otherId: string) {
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

async function personalSpace(db: Db, userId: string): Promise<string | undefined> {
  const row = await db.kysely
    .selectFrom("spaces")
    .select("id")
    .where("owner_id", "=", userId)
    .where("kind", "=", "personal")
    .executeTakeFirst();
  return row?.id;
}

/** Every row that names the page, by table. */
async function rowsOf(db: Db, pageId: string, versionId: string) {
  return {
    pages: await count(db, "pages", "id", pageId),
    versions: await count(db, "versions", "page_id", pageId),
    renditions: await count(db, "renditions", "version_id", versionId),
    comments: await count(db, "comments", "page_id", pageId),
    handoffs: await count(db, "handoffs", "page_id", pageId),
    grants: await count(db, "grants", "page_id", pageId),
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

async function softDelete(db: Db, clock: TestClock, pageId: string) {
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

async function blobCount(db: Db): Promise<number> {
  const r = await db.kysely
    .selectFrom("blobs")
    .select((eb) => eb.fn.countAll<number | string>().as("n"))
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

async function insertKey(db: Db, clock: TestClock, actorId: string) {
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

const keyExists = async (db: Db, key: string) =>
  (await count(db, "idempotency_keys", "key", key)) > 0;

for (const engine of ENGINES) {
  describe(`cleanup: pages (${engine.name})`, () => {
    const t = useDb(engine);

    it("purges a page 30 days after deletion with every row naming it, but no blob", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { page, version, linker } = await seedPage(db, t.clock, owner.id, other.id);
      await softDelete(db, t.clock, page.id);
      const blobs = await blobCount(db);
      const before = await rowsOf(db, page.id, version.id);
      expect(Object.values(before).every((n) => n > 0)).toBe(true);

      // A day short of 30: kept.
      t.clock.advance(RETENTION.deletedPagesMs - DAY);
      await runCleanup({ db, clock: t.clock });
      expect(await rowsOf(db, page.id, version.id)).toEqual(before);

      t.clock.advance(DAY);
      const result = await runCleanup({ db, clock: t.clock });
      expect(result).toMatchObject({ pages: 1, versions: 1, comments: 2 });
      const after = await rowsOf(db, page.id, version.id);
      expect(Object.values(after).every((n) => n === 0)).toBe(true);
      expect(await count(db, "reactions", "user_id", other.id)).toBe(0);

      // The page that linked to it, and the blobs, are untouched.
      expect(await count(db, "pages", "id", linker.id)).toBe(1);
      expect(await count(db, "versions", "page_id", linker.id)).toBe(1);
      expect(await blobCount(db)).toBe(blobs);
    });

    it("keeps pages that are live, restored, or deleted less than 30 days ago", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const live = await seedPage(db, t.clock, owner.id, other.id);
      const restored = await seedPage(db, t.clock, owner.id, other.id);
      const recent = await seedPage(db, t.clock, owner.id, other.id);

      await softDelete(db, t.clock, restored.page.id);
      t.clock.advance(DAY);
      await transaction(
        db,
        async (ctx) => {
          const p = await ctx.q
            .selectFrom("pages")
            .selectAll()
            .where("id", "=", restored.page.id)
            .executeTakeFirstOrThrow();
          await restorePage(ctx, p);
        },
        t.clock,
      );
      t.clock.advance(RETENTION.deletedPagesMs - 2 * DAY);
      await softDelete(db, t.clock, recent.page.id);

      const snapshot = async () => ({
        live: await rowsOf(db, live.page.id, live.version.id),
        restored: await rowsOf(db, restored.page.id, restored.version.id),
        recent: await rowsOf(db, recent.page.id, recent.version.id),
      });
      const before = await snapshot();
      const blobs = await blobCount(db);

      // Well past 30 days after the restored page's deletion, 29 after the recent one's.
      t.clock.advance(RETENTION.deletedPagesMs - DAY);
      await runCleanup({ db, clock: t.clock });
      expect(await snapshot()).toEqual(before);
      expect(await blobCount(db)).toBe(blobs);

      // Once the recent one's 30 days are up, it goes and the others stay.
      t.clock.advance(DAY);
      await runCleanup({ db, clock: t.clock });
      const after = await snapshot();
      expect(after.live).toEqual(before.live);
      expect(after.restored).toEqual(before.restored);
      expect(after.recent.pages).toBe(0);
      expect(after.recent.versions).toBe(0);
      expect(await blobCount(db)).toBe(blobs);
    });
  });

  describe(`cleanup: retention of other data (${engine.name})`, () => {
    const t = useDb(engine);

    it("deletes idempotency keys past their 7 days", async () => {
      const db = t.db();
      const user = (await makeUser(db, t.clock)).user;
      const key = await insertKey(db, t.clock, user.id);
      t.clock.advance(7 * DAY - 1);
      await runCleanup({ db, clock: t.clock });
      expect(await keyExists(db, key)).toBe(true);
      t.clock.advance(1);
      await runCleanup({ db, clock: t.clock });
      expect(await keyExists(db, key)).toBe(false);
    });

    it("deletes events after 90 days", async () => {
      const db = t.db();
      const id = newId("event");
      await db.kysely
        .insertInto("events")
        .values({
          id,
          type: "page.published",
          page_id: null,
          actor_id: null,
          payload: "{}",
          created_at: t.clock.now(),
        })
        .execute();
      t.clock.advance(RETENTION.eventsMs - 1);
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "events", "id", id)).toBe(1);
      t.clock.advance(1);
      const logs: string[] = [];
      await runCleanup({ db, clock: t.clock, log: (m) => logs.push(m) });
      expect(await count(db, "events", "id", id)).toBe(0);
      expect(logs.join("\n")).toMatch(/dropped 1 events older than 90 days/);
    });

    it("deletes handoffs 90 days after they finished, and keeps open ones", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { page } = await seedPage(db, t.clock, owner.id, other.id);
      const thread = await db.kysely
        .selectFrom("comments")
        .select("id")
        .where("page_id", "=", page.id)
        .where("parent_id", "is", null)
        .executeTakeFirstOrThrow();
      // seedPage's handoff stays pending; make it finished now, plus one finished later.
      await db.kysely
        .updateTable("handoffs")
        .set({ state: "done", updated_at: t.clock.now() })
        .where("page_id", "=", page.id)
        .execute();
      const base = {
        page_id: page.id,
        thread_id: thread.id,
        requested_by: other.id,
        target_user_id: owner.id,
        target_session: null,
        note: null,
        agent_note: null,
        claimed_by_token: null,
        claimed_session: null,
        result_version_id: null,
      };
      const now = t.clock.now();
      const pending = newId("handoff");
      const failedLater = newId("handoff");
      await db.kysely
        .insertInto("handoffs")
        .values([
          // Open until it expires in 7 days; finished from then on.
          {
            ...base,
            id: pending,
            state: "pending",
            lease_until: null,
            created_at: now,
            updated_at: now,
            expires_at: now + 7 * DAY,
          },
          {
            ...base,
            id: failedLater,
            state: "failed",
            lease_until: null,
            created_at: now,
            updated_at: now + 30 * DAY,
            expires_at: now + 7 * DAY,
          },
        ])
        .execute();
      const left = async () =>
        (
          await db.kysely
            .selectFrom("handoffs")
            .select(["id", "state"])
            .where("page_id", "=", page.id)
            .execute()
        ).length;

      t.clock.advance(RETENTION.handoffsMs - 1);
      await runCleanup({ db, clock: t.clock });
      expect(await left()).toBe(3);

      t.clock.advance(1); // the done one: 90 days
      await runCleanup({ db, clock: t.clock });
      expect(await left()).toBe(2);
      expect(await count(db, "handoffs", "id", pending)).toBe(1);

      t.clock.advance(7 * DAY); // the pending one expired 90 days ago
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "handoffs", "id", pending)).toBe(0);
      expect(await count(db, "handoffs", "id", failedLater)).toBe(1);

      t.clock.advance(23 * DAY); // the failed one: 90 days after it failed
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "handoffs", "id", failedLater)).toBe(0);
    });

    it("deletes done jobs after 7 days and failed ones after 30, never others", async () => {
      const db = t.db();
      const ctx = () => readCtx(db, t.clock);
      const type = uniq("old");
      const done = `${type}:done`;
      const failed = `${type}:failed`;
      const queued = `${type}:queued`;
      for (const key of [done, failed, queued]) await enqueueJob(ctx(), { type, key });
      await db.kysely.updateTable("jobs").set({ state: "done" }).where("key", "=", done).execute();
      await db.kysely
        .updateTable("jobs")
        .set({ state: "failed" })
        .where("key", "=", failed)
        .execute();
      const exists = async (key: string) => (await getJobByKey(ctx(), key)) !== undefined;

      t.clock.advance(RETENTION.doneJobsMs - 1);
      await runCleanup({ db, clock: t.clock });
      expect(await exists(done)).toBe(true);
      t.clock.advance(1);
      await runCleanup({ db, clock: t.clock });
      expect(await exists(done)).toBe(false);
      expect(await exists(failed)).toBe(true);

      t.clock.advance(RETENTION.failedJobsMs - RETENTION.doneJobsMs);
      await runCleanup({ db, clock: t.clock });
      expect(await exists(failed)).toBe(false);
      expect(await exists(queued)).toBe(true);
    });

    it("deletes in batches until nothing is left", async () => {
      const db = t.db();
      const user = (await makeUser(db, t.clock)).user;
      const keys = [];
      for (let i = 0; i < 7; i++) keys.push(await insertKey(db, t.clock, user.id));
      t.clock.advance(7 * DAY);
      const batches: number[] = [];
      const result = await runCleanup({
        db,
        clock: t.clock,
        batchSize: 3,
        afterBatch: (kind, n) => {
          if (kind === "idempotency_keys") batches.push(n);
        },
      });
      expect(result.idempotency_keys).toBe(7);
      expect(batches).toEqual([3, 3, 1]);
    });
  });

  describe(`cleanup: abort (${engine.name})`, () => {
    const t = useDb(engine);

    it("deletes no further batch once aborted", async () => {
      const db = t.db();
      const user = (await makeUser(db, t.clock)).user;
      const keys = [];
      for (let i = 0; i < 5; i++) keys.push(await insertKey(db, t.clock, user.id));
      const owner = (await makeUser(db, t.clock)).user;
      const { page } = await makePage(db, t.clock, {
        spaceId: (await personalSpace(db, owner.id)) as string,
        ownerId: owner.id,
      });
      await softDelete(db, t.clock, page.id);
      t.clock.advance(RETENTION.deletedPagesMs);

      const abort = new AbortController();
      const run = runCleanup({
        db,
        clock: t.clock,
        batchSize: 2,
        signal: abort.signal,
        afterBatch: () => abort.abort(new Error("timed out")),
      });
      await expect(run).rejects.toThrow("timed out");
      let left = 0;
      for (const k of keys) if (await keyExists(db, k)) left += 1;
      expect(left).toBe(3);
      // Later kinds never started.
      expect(await count(db, "pages", "id", page.id)).toBe(1);
    });

    it("stops when the worker aborts it at shutdown, and the job goes back to the queue", async () => {
      const db = t.db();
      await runCleanup({ db, clock: t.clock }); // what the test before left behind
      const user = (await makeUser(db, t.clock)).user;
      const keys = [];
      for (let i = 0; i < 4; i++) keys.push(await insertKey(db, t.clock, user.id));
      t.clock.advance(7 * DAY);

      let release!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      let batches = 0;
      const worker = new JobWorker({
        db,
        clock: t.clock,
        log: quiet,
        handlers: {
          [CLEANUP_JOB]: cleanupHandler(db, t.clock, quiet, {
            batchSize: 2,
            afterBatch: async () => {
              batches += 1;
              await held;
            },
          }),
        },
      });
      const key = cleanupKey(t.clock.now());
      await enqueueJob(readCtx(db, t.clock), { type: CLEANUP_JOB, key });
      worker.start();
      const end = Date.now() + 10_000;
      while (batches === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
      expect(batches).toBe(1);

      await worker.close(0); // aborts the handler and hands the job back
      release();
      await new Promise((r) => setTimeout(r, 50));
      let left = 0;
      for (const k of keys) if (await keyExists(db, k)) left += 1;
      expect(left).toBe(2);
      expect(batches).toBe(1);
      expect((await getJobByKey(readCtx(db, t.clock), key))?.state).toBe("queued");
    });
  });

  describe(`cleanup: scheduling (${engine.name})`, () => {
    const t = useDb(engine);

    it("keys jobs by UTC hour", () => {
      expect(cleanupKey(Date.UTC(2026, 11, 25, 10, 59, 59))).toBe("cleanup:2026-12-25T10");
      expect(cleanupKey(Date.UTC(2026, 11, 25, 11, 0, 0))).toBe("cleanup:2026-12-25T11");
    });

    it("runs once per hour however often it is scheduled", async () => {
      const db = t.db();
      t.clock.t = Date.UTC(2026, 11, 25, 10, 5);
      const user = (await makeUser(db, t.clock)).user;
      const worker = new JobWorker({
        db,
        clock: t.clock,
        log: quiet,
        handlers: jobHandlers({ db, clock: t.clock }),
      });

      const first = await insertKey(db, t.clock, user.id);
      t.clock.advance(7 * DAY);
      // Several instances schedule the same hour.
      const created = await Promise.all([1, 2, 3].map(() => scheduleCleanup(db, t.clock)));
      expect(created.filter(Boolean)).toHaveLength(1);
      expect(await worker.drain()).toBe(1);
      expect(await keyExists(db, first)).toBe(false);

      // Later in the same hour: the done job is not rerun, so newly expired data waits.
      t.clock.advance(30 * 60_000);
      const third = await insertKey(db, t.clock, user.id);
      await db.kysely
        .updateTable("idempotency_keys")
        .set({ expires_at: t.clock.now() - 1 })
        .where("key", "=", third)
        .execute();
      expect(await scheduleCleanup(db, t.clock)).toBe(false);
      expect(await worker.drain()).toBe(0);
      expect(await keyExists(db, third)).toBe(true);

      // The next hour runs.
      t.clock.advance(60 * 60_000);
      expect(await scheduleCleanup(db, t.clock)).toBe(true);
      expect(await worker.drain()).toBe(1);
      expect(await keyExists(db, third)).toBe(false);
    });

    it("the scheduler enqueues the current hour on start", async () => {
      const db = t.db();
      let woke = 0;
      const scheduler = new CleanupScheduler({
        db,
        clock: t.clock,
        tickMs: 60_000,
        onScheduled: () => {
          woke += 1;
        },
      });
      t.clock.advance(5 * 60 * 60_000);
      await scheduler.tick();
      await scheduler.tick();
      expect(woke).toBe(1);
      expect(await getJobByKey(readCtx(db, t.clock), cleanupKey(t.clock.now()))).toMatchObject({
        type: CLEANUP_JOB,
        state: "queued",
      });
      scheduler.stop();
    });
  });
}
