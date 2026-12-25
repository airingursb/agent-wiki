/**
 * Cleanup under concurrency, aborts and failures (#153 review): an abort rolls
 * the batch in flight back, a restore racing the purge wins, a page that
 * can't be deleted is skipped without blocking the rest, and the smaller
 * retention rules (sessions, expired handoffs, the events window).
 */
import { newId } from "@awiki/core";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import {
  type CleanupKind,
  type Ctx,
  type Db,
  RETENTION,
  restorePage,
  runCleanup,
  transaction,
} from "../../src/index.js";
import { makePage, makeUser } from "../store/fixtures.js";
import { ENGINES, type TestClock, uniq, useDb } from "../store/harness.js";
import {
  count,
  DAY,
  insertKey,
  keyExists,
  personalSpace,
  rowsOf,
  seedPage,
  softDelete,
} from "./cleanup-fixtures.js";

async function plainPage(db: Db, clock: TestClock, ownerId: string) {
  return makePage(db, clock, { spaceId: (await personalSpace(db, ownerId)) as string, ownerId });
}

async function restore(db: Db, clock: TestClock, pageId: string) {
  await transaction(
    db,
    async (ctx) => {
      const p = await ctx.q
        .selectFrom("pages")
        .selectAll()
        .where("id", "=", pageId)
        .executeTakeFirstOrThrow();
      await restorePage(ctx, p);
    },
    clock,
  );
}

async function insertSession(db: Db, userId: string, expiresAt: number) {
  const id = newId("session");
  await db.kysely
    .insertInto("sessions")
    .values({
      id,
      user_id: userId,
      secret_hash: uniq("h"),
      created_at: expiresAt - DAY,
      expires_at: expiresAt,
      user_agent: null,
      last_seen_at: null,
    })
    .execute();
  return id;
}

async function insertEvent(db: Db, createdAt: number) {
  const id = newId("event");
  await db.kysely
    .insertInto("events")
    .values({
      id,
      type: "page.published",
      page_id: null,
      actor_id: null,
      payload: "{}",
      created_at: createdAt,
    })
    .execute();
  return id;
}

async function insertHandoff(
  db: Db,
  pageId: string,
  threadId: string,
  ownerId: string,
  row: {
    state: "working" | "expired";
    updated_at: number;
    expires_at: number;
    lease_until: number | null;
  },
) {
  const id = newId("handoff");
  await db.kysely
    .insertInto("handoffs")
    .values({
      id,
      page_id: pageId,
      thread_id: threadId,
      requested_by: ownerId,
      target_user_id: ownerId,
      target_session: null,
      note: null,
      agent_note: null,
      claimed_by_token: null,
      claimed_session: null,
      result_version_id: null,
      created_at: row.expires_at - DAY,
      ...row,
    })
    .execute();
  return id;
}

async function threadOf(db: Db, pageId: string): Promise<string> {
  const r = await db.kysely
    .selectFrom("comments")
    .select("id")
    .where("page_id", "=", pageId)
    .where("parent_id", "is", null)
    .executeTakeFirstOrThrow();
  return r.id;
}

/** Deletes every past-retention row so each test starts from what it seeds. */
const settle = (db: Db, clock: TestClock) => runCleanup({ db, clock });

for (const engine of ENGINES) {
  describe(`cleanup: abort inside a batch (${engine.name})`, () => {
    const t = useDb(engine);

    it("rolls back the batch in flight and keeps the batches before it", async () => {
      const db = t.db();
      const user = (await makeUser(db, t.clock)).user;
      const keys = [];
      for (let i = 0; i < 5; i++) keys.push(await insertKey(db, t.clock, user.id));
      t.clock.advance(7 * DAY);

      const abort = new AbortController();
      let batches = 0;
      const run = runCleanup({
        db,
        clock: t.clock,
        batchSize: 2,
        signal: abort.signal,
        duringBatch: (kind) => {
          if (kind !== "idempotency_keys") return;
          batches += 1;
          if (batches === 2) abort.abort(new Error("timed out"));
        },
      });
      await expect(run).rejects.toThrow("timed out");
      let left = 0;
      for (const k of keys) if (await keyExists(db, k)) left += 1;
      expect(left).toBe(3); // the first batch (2) committed; the second rolled back
    });

    it("rolls back a page batch aborted after its deletes", async () => {
      const db = t.db();
      await settle(db, t.clock);
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { page, version } = await seedPage(db, t.clock, owner.id, other.id);
      await softDelete(db, t.clock, page.id);
      const before = await rowsOf(db, page.id, version.id);
      t.clock.advance(RETENTION.deletedPagesMs);

      const abort = new AbortController();
      const run = runCleanup({
        db,
        clock: t.clock,
        signal: abort.signal,
        duringBatch: (kind, stage) => {
          if (kind === "pages" && stage === "deleted") abort.abort(new Error("shutting down"));
        },
      });
      await expect(run).rejects.toThrow("shutting down");
      expect(await rowsOf(db, page.id, version.id)).toEqual(before);
    });

    it("deletes nothing of a page batch aborted between its pick and its deletes", async () => {
      const db = t.db();
      await settle(db, t.clock);
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { page, version } = await seedPage(db, t.clock, owner.id, other.id);
      await softDelete(db, t.clock, page.id);
      const before = await rowsOf(db, page.id, version.id);
      t.clock.advance(RETENTION.deletedPagesMs);

      const abort = new AbortController();
      const stages: string[] = [];
      const run = runCleanup({
        db,
        clock: t.clock,
        signal: abort.signal,
        duringBatch: (kind, stage) => {
          if (kind !== "pages") return;
          stages.push(stage);
          abort.abort(new Error("lease lost"));
        },
      });
      await expect(run).rejects.toThrow("lease lost");
      expect(stages).toEqual(["picked"]); // stopped before deleting anything
      expect(await rowsOf(db, page.id, version.id)).toEqual(before);
    });
  });

  describe(`cleanup: page selection (${engine.name})`, () => {
    const t = useDb(engine);

    it("picks each batch afresh: a page restored after the first batch is kept", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const first = await plainPage(db, t.clock, owner.id);
      const second = await plainPage(db, t.clock, owner.id);
      await softDelete(db, t.clock, first.page.id);
      t.clock.advance(1);
      await softDelete(db, t.clock, second.page.id);
      t.clock.advance(RETENTION.deletedPagesMs);

      const result = await runCleanup({
        db,
        clock: t.clock,
        purgeBatchSize: 1,
        afterBatch: async (kind, n) => {
          if (kind === "pages" && n === 1) await restore(db, t.clock, second.page.id);
        },
      });
      expect(result.pages).toBe(1);
      expect(await count(db, "pages", "id", first.page.id)).toBe(0);
      expect(await count(db, "pages", "id", second.page.id)).toBe(1);
      expect(await count(db, "versions", "page_id", second.page.id)).toBe(1);
    });

    it("keeps a page deleted 30 days less 1 ms ago, and purges it 1 ms later", async () => {
      const db = t.db();
      await settle(db, t.clock);
      const owner = (await makeUser(db, t.clock)).user;
      const { page } = await plainPage(db, t.clock, owner.id);
      await softDelete(db, t.clock, page.id);
      t.clock.advance(RETENTION.deletedPagesMs - 1);
      expect((await runCleanup({ db, clock: t.clock })).pages).toBe(0);
      expect(await count(db, "pages", "id", page.id)).toBe(1);
      t.clock.advance(1);
      expect((await runCleanup({ db, clock: t.clock })).pages).toBe(1);
      expect(await count(db, "pages", "id", page.id)).toBe(0);
    });
  });

  describe(`cleanup: a page that can't be purged (${engine.name})`, () => {
    const t = useDb(engine);

    it("is retried alone, logged without its id, and skipped; the rest go on", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const blocked = await plainPage(db, t.clock, owner.id);
      const others = [
        await plainPage(db, t.clock, owner.id),
        await plainPage(db, t.clock, owner.id),
      ];
      // A table cleanup doesn't know about (a later migration, a stray foreign key).
      const ns = db.schema ? `${db.schema}.` : "";
      const table = `${ns}blocker_${uniq("t").replace(/-/g, "_")}`;
      await sql`CREATE TABLE ${sql.raw(table)} (page_id TEXT NOT NULL REFERENCES ${sql.raw(ns)}pages (id))`.execute(
        db.kysely,
      );
      await sql`INSERT INTO ${sql.raw(table)} (page_id) VALUES (${blocked.page.id})`.execute(
        db.kysely,
      );
      // The blocked page is the oldest, so it sits in the first batch with another.
      await softDelete(db, t.clock, blocked.page.id);
      for (const p of others) {
        t.clock.advance(1);
        await softDelete(db, t.clock, p.page.id);
      }
      const session = await insertSession(db, owner.id, t.clock.now());
      t.clock.advance(RETENTION.deletedPagesMs);

      const logs: string[] = [];
      const kinds: CleanupKind[] = [];
      const result = await runCleanup({
        db,
        clock: t.clock,
        purgeBatchSize: 2,
        log: (m) => logs.push(m),
        afterBatch: (kind) => {
          if (kinds.at(-1) !== kind) kinds.push(kind);
        },
      });
      expect(result).toMatchObject({ pages: 2, pages_failed: 1, sessions: 1 });
      expect(await count(db, "pages", "id", blocked.page.id)).toBe(1);
      expect(await count(db, "versions", "page_id", blocked.page.id)).toBe(1);
      for (const p of others) expect(await count(db, "pages", "id", p.page.id)).toBe(0);
      expect(await count(db, "sessions", "id", session)).toBe(0);
      // Pages run last, so they never hold the other kinds back.
      expect(kinds.at(-1)).toBe("pages");
      expect(kinds.indexOf("pages")).toBe(kinds.length - 1);

      const line = logs.find((m) => m.includes("could not purge"));
      expect(line).toMatch(/could not purge 1 pages \((SQLITE_CONSTRAINT_FOREIGNKEY|23503)\)/);
      const all = logs.join("\n");
      expect(all).not.toContain(blocked.page.id);
      expect(all).not.toContain(blocked.page.title);

      // The next run is not stuck either: it skips the page again and finishes.
      const again = await runCleanup({ db, clock: t.clock, purgeBatchSize: 2, log: () => {} });
      expect(again).toMatchObject({ pages: 0, pages_failed: 1 });
      await sql`DROP TABLE ${sql.raw(table)}`.execute(db.kysely);
      expect((await runCleanup({ db, clock: t.clock })).pages).toBe(1);
    });
  });

  describe(`cleanup: sessions, handoffs, events (${engine.name})`, () => {
    const t = useDb(engine);

    it("deletes expired sessions in batches and keeps live ones", async () => {
      const db = t.db();
      const user = (await makeUser(db, t.clock)).user;
      const now = t.clock.now();
      const expired = [];
      for (let i = 0; i < 3; i++) expired.push(await insertSession(db, user.id, now - i));
      const live = await insertSession(db, user.id, now + 1);
      const batches: number[] = [];
      const result = await runCleanup({
        db,
        clock: t.clock,
        batchSize: 2,
        afterBatch: (kind, n) => {
          if (kind === "sessions") batches.push(n);
        },
      });
      expect(result.sessions).toBe(3);
      expect(batches).toEqual([2, 1]);
      for (const id of expired) expect(await count(db, "sessions", "id", id)).toBe(0);
      expect(await count(db, "sessions", "id", live)).toBe(1);
    });

    it("counts an expired handoff's 90 days from when it expired, not when it was marked", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { page } = await seedPage(db, t.clock, owner.id, other.id);
      const thread = await threadOf(db, page.id);
      const now = t.clock.now();
      // Expired now; marked `expired` ten days later, when a new handoff was asked for.
      const id = await insertHandoff(db, page.id, thread, owner.id, {
        state: "expired",
        expires_at: now,
        updated_at: now + 10 * DAY,
        lease_until: null,
      });
      t.clock.advance(RETENTION.handoffsMs - 1);
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "handoffs", "id", id)).toBe(1);
      t.clock.advance(1);
      await runCleanup({ db, clock: t.clock });
      expect(await count(db, "handoffs", "id", id)).toBe(0);
    });
  });

  describe(`cleanup: the events window (${engine.name})`, () => {
    const t = useDb(engine);

    it("looks only at the oldest events by seq, and logs dropped events right away", async () => {
      const db = t.db();
      const now = t.clock.now();
      const old = await insertEvent(db, now - RETENTION.eventsMs);
      const recent = [await insertEvent(db, now), await insertEvent(db, now)];
      // Older than the two before it (an instance with a slow clock).
      const skewed = await insertEvent(db, now - RETENTION.eventsMs - DAY);

      const logs: string[] = [];
      const abort = new AbortController();
      const run = runCleanup({
        db,
        clock: t.clock,
        batchSize: 2,
        signal: abort.signal,
        log: (m) => logs.push(m),
        afterBatch: (kind) => {
          if (kind === "sessions") abort.abort(new Error("stop"));
        },
      });
      await expect(run).rejects.toThrow("stop");
      // Logged as soon as the events step finished, before the run was cut short.
      expect(logs.join("\n")).toMatch(/dropped 1 events older than 90 days/);
      expect(await count(db, "events", "id", old)).toBe(0);
      // Behind two newer events: it waits until they go.
      expect(await count(db, "events", "id", skewed)).toBe(1);
      for (const id of recent) expect(await count(db, "events", "id", id)).toBe(1);
    });
  });

  if (engine.name !== "pg") continue;

  describe("cleanup: concurrent writers (pg)", () => {
    const t = useDb(engine);

    /** Opens a transaction that runs `write`, then holds it open until released. */
    function held(db: Db, write: (ctx: Ctx) => Promise<void>) {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let ready!: (pid: number) => void;
      const started = new Promise<number>((r) => {
        ready = r;
      });
      const done = transaction(
        db,
        async (ctx) => {
          await write(ctx);
          const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(
            ctx.q,
          );
          ready(Number(rows[0]?.pid));
          await gate;
        },
        t.clock,
      );
      return { started, release, done };
    }

    /** Waits until some backend is blocked by `pid`. */
    async function blockedBy(db: Db, pid: number): Promise<boolean> {
      const end = Date.now() + 5_000;
      while (Date.now() < end) {
        const { rows } = await sql<{ n: number | string }>`
          SELECT count(*) AS n FROM pg_stat_activity WHERE ${pid} = ANY (pg_blocking_pids(pid))
        `.execute(db.kysely);
        if (Number(rows[0]?.n) > 0) return true;
        await new Promise((r) => setTimeout(r, 10));
      }
      return false;
    }

    it("never purges a page whose restore is still uncommitted", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const { page } = await plainPage(db, t.clock, owner.id);
      await softDelete(db, t.clock, page.id);
      t.clock.advance(RETENTION.deletedPagesMs);

      const tx = held(db, async (ctx) => {
        const p = await ctx.q
          .selectFrom("pages")
          .selectAll()
          .where("id", "=", page.id)
          .executeTakeFirstOrThrow();
        await restorePage(ctx, p);
      });
      await tx.started;
      const run = runCleanup({ db, clock: t.clock });
      // The purge skips the locked page instead of waiting for it.
      const finished = await Promise.race([
        run.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 2_000)),
      ]);
      tx.release();
      await tx.done;
      const result = await run;
      expect(await count(db, "pages", "id", page.id)).toBe(1);
      expect(await count(db, "versions", "page_id", page.id)).toBe(1);
      expect(result.pages).toBe(0);
      expect(finished).toBe(true);
    });

    it("holds picked pages locked: a restore can't commit between the pick and the purge", async () => {
      const db = t.db();
      await settle(db, t.clock);
      const owner = (await makeUser(db, t.clock)).user;
      const { page } = await plainPage(db, t.clock, owner.id);
      await softDelete(db, t.clock, page.id);
      t.clock.advance(RETENTION.deletedPagesMs);

      let restoring: Promise<boolean> | undefined;
      let restoredInGap: boolean | undefined;
      const result = await runCleanup({
        db,
        clock: t.clock,
        duringBatch: async (kind, stage) => {
          if (kind !== "pages" || stage !== "picked") return;
          restoring = restore(db, t.clock, page.id).then(() => true);
          restoredInGap = await Promise.race([
            restoring,
            new Promise<boolean>((r) => setTimeout(() => r(false), 500)),
          ]);
        },
      });
      await restoring;
      // The restore waited for the purge, then found no page: the purge won cleanly.
      expect(restoredInGap).toBe(false);
      expect(result.pages).toBe(1);
      expect(await count(db, "pages", "id", page.id)).toBe(0);
    });

    it("re-checks a handoff changed by a concurrent commit before deleting it", async () => {
      const db = t.db();
      const owner = (await makeUser(db, t.clock)).user;
      const other = (await makeUser(db, t.clock)).user;
      const { page } = await seedPage(db, t.clock, owner.id, other.id);
      const thread = await threadOf(db, page.id);
      const now = t.clock.now();
      // seedPage's handoff is the thread's open one (one per thread): make it a
      // working one whose expiry and lease ran out long ago.
      const { id } = await db.kysely
        .updateTable("handoffs")
        .set({ state: "working", expires_at: now, updated_at: now, lease_until: now })
        .where("thread_id", "=", thread)
        .returning("id")
        .executeTakeFirstOrThrow();
      t.clock.advance(RETENTION.handoffsMs + DAY);

      // A lease renewed (uncommitted) while cleanup reads the handoff as finished.
      const tx = held(db, async (ctx) => {
        await ctx.q
          .updateTable("handoffs")
          .set({ lease_until: t.clock.now() + 60_000 })
          .where("id", "=", id)
          .execute();
      });
      const pid = await tx.started;
      const run = runCleanup({ db, clock: t.clock });
      expect(await blockedBy(db, pid)).toBe(true);
      tx.release();
      await tx.done;
      await run;
      expect(await count(db, "handoffs", "id", id)).toBe(1);
    });
  });
}
