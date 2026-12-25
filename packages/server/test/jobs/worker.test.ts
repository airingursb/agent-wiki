import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Db,
  enqueueJob,
  getJob,
  getJobByKey,
  type JobHandler,
  JobWorker,
  jobCounts,
  MIN_LEASE_MS,
  openPostgres,
  readCtx,
} from "../../src/index.js";
import { ENGINES, PG_URL, uniq, useDb } from "../store/harness.js";

/** Resolves once `check` is true; fails the test after `ms`. */
async function until(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const quiet = { log: () => {} };

interface Gate {
  started: boolean;
  wait: Promise<void>;
  open: () => void;
}

/** A handler holds on `wait` until the test calls `open`. */
function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { started: false, wait, open };
}

for (const engine of ENGINES) {
  describe(`jobs (${engine.name})`, () => {
    const t = useDb(engine);
    const ctx = () => t.ctx();

    it("keeps one job per key, whatever its state", async () => {
      const type = uniq("dedupe");
      const key = `${type}:v_1`;
      const first = await enqueueJob(ctx(), { type, key, payload: { n: 1 } });
      const second = await enqueueJob(ctx(), { type, key, payload: { n: 2 } });
      expect(first.created).toBe(true);
      expect(second).toEqual({ id: first.id, created: false, state: "queued" });
      expect(first.id).toMatch(/^job_[0-9a-z]{12}$/);

      const seen: unknown[] = [];
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: { [type]: { run: async (p) => void seen.push(p) } },
        ...quiet,
      });
      expect(await worker.drain()).toBe(1);
      expect(seen).toEqual([{ n: 1 }]);

      // Scheduling finished work again is harmless (§4.5).
      const third = await enqueueJob(ctx(), { type, key, payload: { n: 3 } });
      expect(third).toEqual({ id: first.id, created: false, state: "done" });
      expect(await worker.drain()).toBe(0);
      expect(seen).toHaveLength(1);
    });

    it("keeps one job when the same key is scheduled concurrently", async () => {
      const type = uniq("race");
      const key = `${type}:x`;
      const results = await Promise.all(
        Array.from({ length: 8 }, () => enqueueJob(ctx(), { type, key })),
      );
      expect(new Set(results.map((r) => r.id)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
    });

    it("retries a failing job after a backoff until it succeeds", async () => {
      const type = uniq("flaky");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      const attempts: number[] = [];
      const handler: JobHandler = {
        backoffMs: (attempt) => attempt * 1000,
        run: async (_p, job) => {
          attempts.push(job.attempt);
          if (job.attempt < 3) throw new Error(`boom ${job.attempt}`);
        },
      };
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: { [type]: handler },
        ...quiet,
      });

      expect(await worker.drain()).toBe(1);
      let row = await getJob(ctx(), id);
      expect(row).toMatchObject({ state: "queued", attempts: 1, last_error: "boom 1" });
      expect(row?.run_after).toBe(t.clock.now() + 1000);
      expect(row?.locked_until).toBeNull();

      // Not before its backoff.
      expect(await worker.drain()).toBe(0);
      t.clock.advance(1000);
      expect(await worker.drain()).toBe(1);
      row = await getJob(ctx(), id);
      expect(row).toMatchObject({ state: "queued", attempts: 2, last_error: "boom 2" });
      expect(row?.run_after).toBe(t.clock.now() + 2000);

      t.clock.advance(2000);
      expect(await worker.drain()).toBe(1);
      row = await getJob(ctx(), id);
      expect(row).toMatchObject({
        state: "done",
        attempts: 3,
        last_error: null,
        locked_until: null,
      });
      expect(attempts).toEqual([1, 2, 3]);
    });

    it("marks a job failed with its last error once attempts run out", async () => {
      const type = uniq("doomed");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      let runs = 0;
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: {
          [type]: {
            maxAttempts: 3,
            backoffMs: () => 0,
            run: async (_p, job) => {
              runs += 1;
              throw new Error(`still broken (${job.attempt})`);
            },
          },
        },
        ...quiet,
      });
      expect(await worker.drain()).toBe(3);
      expect(runs).toBe(3);
      expect(await getJob(ctx(), id)).toMatchObject({
        state: "failed",
        attempts: 3,
        last_error: "still broken (3)",
        locked_until: null,
      });
      // Failed jobs stay failed; scheduling the key again does not revive it.
      expect(await enqueueJob(ctx(), { type, key: `${type}:1` })).toMatchObject({
        created: false,
        state: "failed",
      });
      expect(await worker.drain()).toBe(0);
      expect(await jobCounts(ctx())).toContainEqual({ type, state: "failed", count: 1 });
    });

    it("only claims job types it has a handler for", async () => {
      const mine = uniq("mine");
      const other = uniq("other");
      await enqueueJob(ctx(), { type: other, key: `${other}:1` });
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: { [mine]: { run: async () => {} } },
        ...quiet,
      });
      expect(await worker.drain()).toBe(0);
      expect(await getJobByKey(ctx(), `${other}:1`)).toMatchObject({
        state: "queued",
        attempts: 0,
      });
    });

    it("takes over a job whose worker died, and gives up after the last attempt", async () => {
      const type = uniq("orphan");
      const a = await enqueueJob(ctx(), { type, key: `${type}:a` });
      const b = await enqueueJob(ctx(), { type, key: `${type}:b` });
      const now = t.clock.now();
      // A worker claimed them and vanished: running, lease in the past.
      await t
        .db()
        .kysely.updateTable("jobs")
        .set({ state: "running", attempts: 1, locked_until: now - 1 })
        .where("id", "=", a.id)
        .execute();
      await t
        .db()
        .kysely.updateTable("jobs")
        .set({ state: "running", attempts: 2, locked_until: now - 1 })
        .where("id", "=", b.id)
        .execute();
      const ran: string[] = [];
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: { [type]: { maxAttempts: 2, run: async (_p, job) => void ran.push(job.key) } },
        ...quiet,
      });
      expect(await worker.drain()).toBe(1);
      expect(ran).toEqual([`${type}:a`]);
      expect(await getJob(ctx(), a.id)).toMatchObject({ state: "done", attempts: 2 });
      const lost = await getJob(ctx(), b.id);
      expect(lost).toMatchObject({ state: "failed", attempts: 2 });
      expect(lost?.last_error).toMatch(/lease expired/);
    });

    it("does not take a job whose lease is still held", async () => {
      const type = uniq("held");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      await t
        .db()
        .kysely.updateTable("jobs")
        .set({ state: "running", attempts: 1, locked_until: t.clock.now() + 60_000 })
        .where("id", "=", id)
        .execute();
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: { [type]: { run: async () => {} } },
        ...quiet,
      });
      expect(await worker.drain()).toBe(0);
    });

    it("waits for a running job on shutdown", async () => {
      const type = uniq("slow");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      let open!: () => void;
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const worker = new JobWorker({
        db: t.db(),
        handlers: { [type]: { run: () => gate } },
        pollMs: 10,
        ...quiet,
      });
      worker.start();
      await until(() => worker.runningJobs().includes(id));
      let closed = false;
      const closing = worker.close(10_000).then(() => {
        closed = true;
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(closed).toBe(false);
      expect((await getJob(ctx(), id))?.state).toBe("running");
      open();
      await closing;
      expect(await getJob(ctx(), id)).toMatchObject({ state: "done", attempts: 1 });
    });

    it("puts a job back in the queue when shutdown times out", async () => {
      const type = uniq("stuck");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      let aborted = false;
      const worker = new JobWorker({
        db: t.db(),
        handlers: {
          [type]: {
            run: (_p, job) =>
              new Promise<void>((resolve) => {
                job.signal.addEventListener("abort", () => {
                  aborted = true;
                  // Finishes late, after the job was handed back: must not count.
                  setTimeout(resolve, 20);
                });
              }),
          },
        },
        pollMs: 10,
        ...quiet,
      });
      worker.start();
      await until(() => worker.runningJobs().includes(id));
      await worker.close(50);
      expect(aborted).toBe(true);
      expect(await getJob(ctx(), id)).toMatchObject({
        state: "queued",
        attempts: 1,
        locked_until: null,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect((await getJob(ctx(), id))?.state).toBe("queued");

      // The next start runs it.
      const next = new JobWorker({
        db: t.db(),
        handlers: { [type]: { run: async () => {} } },
        ...quiet,
      });
      expect(await next.drain()).toBe(1);
      expect(await getJob(ctx(), id)).toMatchObject({ state: "done", attempts: 2 });
    });

    it("rejects a lease too short to renew, and a non-positive timeout", () => {
      expect(() => new JobWorker({ db: t.db(), handlers: {}, leaseMs: 1000 })).toThrow(/leaseMs/);
      expect(
        () => new JobWorker({ db: t.db(), handlers: { x: { timeoutMs: 0, run: async () => {} } } }),
      ).toThrow(/timeoutMs/);
    });

    it.each(["succeeds", "throws"])(
      "leaves the new holder's row alone when a worker whose lease ran out %s",
      async (how) => {
        const type = uniq("fence");
        const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
        const a = gate();
        const b = gate();
        const worker = (g: Gate) =>
          new JobWorker({
            db: t.db(),
            clock: t.clock,
            leaseMs: MIN_LEASE_MS,
            handlers: {
              [type]: {
                backoffMs: () => 0,
                run: async () => {
                  g.started = true;
                  await g.wait;
                  if (g === a && how === "throws") throw new Error("late failure");
                },
              },
            },
            ...quiet,
          });
        const aDrain = worker(a).drain();
        await until(() => a.started);
        // A stalls past its lease; B takes the job over.
        t.clock.advance(MIN_LEASE_MS + 1);
        const bDrain = worker(b).drain();
        await until(() => b.started);
        const held = await getJob(ctx(), id);
        expect(held).toMatchObject({ state: "running", attempts: 2 });

        a.open();
        await aDrain;
        expect(await getJob(ctx(), id)).toEqual(held);

        b.open();
        await bDrain;
        expect(await getJob(ctx(), id)).toMatchObject({ state: "done", attempts: 2 });
      },
    );

    it("renews the lease while the handler runs", async () => {
      const type = uniq("renew");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      const g = gate();
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        leaseMs: MIN_LEASE_MS,
        handlers: {
          [type]: {
            run: async () => {
              g.started = true;
              await g.wait;
            },
          },
        },
        ...quiet,
      });
      const draining = worker.drain();
      await until(() => g.started);
      expect((await getJob(ctx(), id))?.locked_until).toBe(t.clock.now() + MIN_LEASE_MS);
      t.clock.advance(500);
      // Renewals run every third of the lease (1 s here).
      await until(
        async () => (await getJob(ctx(), id))?.locked_until === t.clock.now() + MIN_LEASE_MS,
        5000,
      );
      g.open();
      await draining;
      expect(await getJob(ctx(), id)).toMatchObject({ state: "done", locked_until: null });
    });

    it("aborts a handler whose lease another worker took, and writes nothing", async () => {
      const type = uniq("lost");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      let signal: AbortSignal | undefined;
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        leaseMs: MIN_LEASE_MS,
        handlers: {
          [type]: {
            run: (_p, job) =>
              new Promise<void>((resolve) => {
                signal = job.signal;
                // Returns normally once stopped: that result must not be recorded.
                job.signal.addEventListener("abort", () => resolve());
              }),
          },
        },
        ...quiet,
      });
      const draining = worker.drain();
      await until(() => signal !== undefined);
      // Another worker took it over meanwhile: attempt 2 under its own lease.
      await t
        .db()
        .kysely.updateTable("jobs")
        .set({ attempts: 2, locked_until: t.clock.now() + 60_000 })
        .where("id", "=", id)
        .execute();
      const taken = await getJob(ctx(), id);
      await until(() => signal?.aborted === true, 5000);
      await draining;
      expect(String(signal?.reason)).toMatch(/lease lost/);
      expect(await getJob(ctx(), id)).toEqual(taken);
      expect(worker.runningJobs()).toEqual([]);
    });

    it("keeps track of a job it claimed again after its own lease ran out", async () => {
      const type = uniq("reclaim");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      const first = gate();
      const second = gate();
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        leaseMs: MIN_LEASE_MS,
        handlers: {
          [type]: {
            run: async (_p, job) => {
              const g = job.attempt === 1 ? first : second;
              g.started = true;
              await g.wait;
            },
          },
        },
        ...quiet,
      });
      const firstDrain = worker.drain();
      await until(() => first.started);
      t.clock.advance(MIN_LEASE_MS + 1);
      const secondDrain = worker.drain();
      await until(() => second.started);

      first.open();
      await firstDrain;
      // The stale attempt ending must not forget the live one.
      expect(worker.runningJobs()).toEqual([id]);
      second.open();
      await secondDrain;
      expect(worker.runningJobs()).toEqual([]);
      expect(await getJob(ctx(), id)).toMatchObject({ state: "done", attempts: 2 });
    });

    it("aborts a handler past its timeout and counts the attempt as failed", async () => {
      const type = uniq("hung");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      const signals: AbortSignal[] = [];
      const worker = new JobWorker({
        db: t.db(),
        clock: t.clock,
        handlers: {
          [type]: {
            timeoutMs: 50,
            maxAttempts: 2,
            backoffMs: () => 0,
            // Ignores its signal and never returns.
            run: (_p, job) => {
              signals.push(job.signal);
              return new Promise<void>(() => {});
            },
          },
        },
        ...quiet,
      });
      // Without a timeout this never returns.
      expect(await worker.drain()).toBe(2);
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);
      expect(await getJob(ctx(), id)).toMatchObject({
        state: "failed",
        attempts: 2,
        last_error: "timed out after 50 ms",
        locked_until: null,
      });
      expect(worker.runningJobs()).toEqual([]);
    });

    it("hands back, unrun, a job claimed while shutdown began", async () => {
      const type = uniq("late");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1`, runAfter: 1 });
      let ran = false;
      let closing: Promise<void> | undefined;
      let worker: JobWorker | undefined;
      // The claim reads the clock inside its transaction: close right then.
      const clock = {
        now: () => {
          if (worker && !closing) closing = worker.close(10_000);
          return t.clock.now();
        },
      };
      worker = new JobWorker({
        db: t.db(),
        clock,
        handlers: {
          [type]: {
            run: async () => {
              ran = true;
            },
          },
        },
        pollMs: 10,
        ...quiet,
      });
      worker.start();
      await until(() => closing !== undefined);
      await closing;
      await until(async () => (await getJob(ctx(), id))?.state !== "running");
      expect(ran).toBe(false);
      expect(await getJob(ctx(), id)).toMatchObject({
        state: "queued",
        attempts: 0,
        run_after: 1,
        locked_until: null,
      });
    });

    it("returns from close only once abandoned handlers no longer hold the worker", async () => {
      const type = uniq("deaf");
      const { id } = await enqueueJob(ctx(), { type, key: `${type}:1` });
      const worker = new JobWorker({
        db: t.db(),
        // Ignores its signal and never returns.
        handlers: { [type]: { run: () => new Promise<void>(() => {}) } },
        pollMs: 10,
        ...quiet,
      });
      worker.start();
      await until(() => worker.runningJobs().includes(id));
      await worker.close(50);
      expect(worker.runningJobs()).toEqual([]);
      expect(await getJob(ctx(), id)).toMatchObject({ state: "queued", attempts: 1 });
    });

    describe("two workers on one queue", () => {
      let second: Db;
      beforeAll(() => {
        // Postgres: a second pool on the same schema, as a second instance would have.
        second =
          engine.name === "pg" && PG_URL
            ? openPostgres({ url: PG_URL, schema: t.db().schema ?? "awiki", max: 4 })
            : t.db();
      });
      afterAll(async () => {
        if (second !== t.db()) await second.close();
      });

      it("never runs the same job twice", async () => {
        const type = uniq("shared");
        const total = 60;
        for (let i = 0; i < total; i++) await enqueueJob(ctx(), { type, key: `${type}:${i}` });
        const runs = new Map<string, number>();
        const byWorker = { a: 0, b: 0 };
        const handler = (name: "a" | "b"): JobHandler => ({
          run: async (_p, job) => {
            runs.set(job.key, (runs.get(job.key) ?? 0) + 1);
            byWorker[name] += 1;
            await new Promise((r) => setTimeout(r, 3));
          },
        });
        const a = new JobWorker({
          db: t.db(),
          handlers: { [type]: handler("a") },
          concurrency: 4,
          pollMs: 5,
          ...quiet,
        });
        const b = new JobWorker({
          db: second,
          handlers: { [type]: handler("b") },
          concurrency: 4,
          pollMs: 5,
          ...quiet,
        });
        a.start();
        b.start();
        await until(async () => {
          const done = await readCtx(t.db())
            .q.selectFrom("jobs")
            .select((eb) => eb.fn.countAll<number | string>().as("n"))
            .where("type", "=", type)
            .where("state", "=", "done")
            .executeTakeFirstOrThrow();
          return Number(done.n) === total;
        });
        await Promise.all([a.close(), b.close()]);
        expect(runs.size).toBe(total);
        expect([...runs.values()].every((n) => n === 1)).toBe(true);
        expect(byWorker.a + byWorker.b).toBe(total);
        if (engine.name === "pg") {
          // Both instances took part.
          expect(byWorker.a).toBeGreaterThan(0);
          expect(byWorker.b).toBeGreaterThan(0);
        }
      });

      it.runIf(engine.name === "pg")("skips a job another instance holds locked", async () => {
        const type = uniq("locked");
        const first = await enqueueJob(ctx(), { type, key: `${type}:1`, runAfter: 1 });
        await enqueueJob(ctx(), { type, key: `${type}:2`, runAfter: 2 });
        const ran: string[] = [];
        const worker = new JobWorker({
          db: t.db(),
          handlers: { [type]: { run: async (_p, job) => void ran.push(job.key) } },
          ...quiet,
        });
        // The other instance is between its SELECT … FOR UPDATE and its commit.
        await second.kysely.transaction().execute(async (trx) => {
          await trx
            .selectFrom("jobs")
            .select("id")
            .where("id", "=", first.id)
            .forUpdate()
            .execute();
          // Without SKIP LOCKED this would wait for the lock, i.e. forever.
          expect(await worker.drain()).toBe(1);
        });
        expect(ran).toEqual([`${type}:2`]);
        expect(await worker.drain()).toBe(1);
        expect(ran).toEqual([`${type}:2`, `${type}:1`]);
      });
    });

    it("counts waiting, running and failed jobs by type", async () => {
      const type = uniq("count");
      await enqueueJob(ctx(), { type, key: `${type}:1` });
      await enqueueJob(ctx(), { type, key: `${type}:2` });
      const counts = (await jobCounts(ctx())).filter((c) => c.type === type);
      expect(counts).toEqual([{ type, state: "queued", count: 2 }]);
    });
  });
}
