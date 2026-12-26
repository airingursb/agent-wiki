import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAwikiError } from "@awiki/core";
import BetterSqlite3 from "better-sqlite3";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { DiskBlobStore } from "../../src/blobs/disk.js";
import { openSqlite } from "../../src/db/connect.js";
import { migrate } from "../../src/db/migrate.js";
import { sqlitePath } from "../../src/start/backup.js";
import { loadStartConfig } from "../../src/start/config.js";
import { verifyServer } from "../../src/start/verify.js";
import { classifyPostgresError } from "../../src/start/verify-db.js";
import { insertAsset } from "../../src/store/assets.js";
import { recordBlob } from "../../src/store/blobs.js";
import { transaction } from "../../src/store/tx.js";
import { fakeS3, s3Store } from "../helpers/fake-s3.js";
import { TestClock } from "../store/harness.js";
import { seedPages } from "./seed.js";

/** `verifyServer` (§18.3): what it refuses to call a verdict, and what it does. */
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "awiki-verify-server-"));
  dirs.push(d);
  return d;
}

const PG_URL = process.env.AWIKI_TEST_PG_URL;

/** A local port nothing listens on. */
async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

const configFor = (flags: Record<string, string>, env: Record<string, string> = {}) =>
  loadStartConfig({ flags, env, cwd: "/" }).config;

async function rejection(p: Promise<unknown>) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!isAwikiError(err)) throw new Error(`expected an AwikiError, got ${String(err)}`);
  return err;
}

/** A migrated SQLite data dir with three pages on disk blobs. */
async function seededDataDir(extra?: (raw: BetterSqlite3.Database) => void) {
  const data = await tempDir();
  const start = configFor({ data });
  await mkdir(start.blobsDir, { recursive: true });
  const db = openSqlite(sqlitePath(start));
  try {
    await migrate(db);
    await seedPages(db, new TestClock(), new DiskBlobStore(start.blobsDir), ["a", "b", "c"]);
  } finally {
    await db.close();
  }
  if (extra) {
    const raw = new BetterSqlite3(sqlitePath(start));
    try {
      extra(raw);
    } finally {
      raw.close();
    }
  }
  return start;
}

/** Overwrites the first page of a table's b-tree with garbage, keeping the file size. */
async function smashTable(file: string, table: string): Promise<void> {
  const raw = new BetterSqlite3(file);
  const pageSize = raw.pragma("page_size", { simple: true }) as number;
  const root = (
    raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table) as {
      rootpage: number;
    }
  ).rootpage;
  raw.pragma("journal_mode = DELETE");
  raw.close();
  const fh = await open(file, "r+");
  try {
    await fh.write(Buffer.alloc(pageSize, 0xa5), 0, pageSize, (root - 1) * pageSize);
  } finally {
    await fh.close();
  }
}

describe("verifyServer on S3", () => {
  const env = { AWIKI_S3_ACCESS_KEY_ID: "key", AWIKI_S3_SECRET_ACCESS_KEY: "secret" };
  const blobsUrl = (bucket: string) =>
    `s3://${bucket}/blobs?endpoint=https://ref.supabase.co/storage/v1/s3&region=auto`;

  it("checks every body against the bucket", async () => {
    const fake = fakeS3();
    const data = await tempDir();
    const start = configFor({ data, blobs: blobsUrl("awiki") }, env);
    const db = openSqlite(sqlitePath(start));
    try {
      await migrate(db);
      await seedPages(db, new TestClock(), s3Store(fake), ["one", "two"]);
    } finally {
      await db.close();
    }
    const report = await verifyServer(start, {}, { fetch: fake.fetch });
    expect(report).toMatchObject({ ok: true, blobs: 2, blob_store: "s3", quick_check: ["ok"] });
  });

  it("checks every asset against the bucket and reports a missing one (#169)", async () => {
    const fake = fakeS3();
    const data = await tempDir();
    const start = configFor({ data, blobs: blobsUrl("awiki") }, env);
    const db = openSqlite(sqlitePath(start));
    const store = s3Store(fake);
    let asset: Awaited<ReturnType<typeof insertAsset>>;
    try {
      await migrate(db);
      const clock = new TestClock();
      const { versions } = await seedPages(db, clock, store, ["one"]);
      const page = await db.kysely
        .selectFrom("pages")
        .selectAll()
        .where("id", "=", versions[0]?.page_id as string)
        .executeTakeFirstOrThrow();
      const ref = await store.put(new TextEncoder().encode("a picture"));
      asset = await transaction(
        db,
        async (ctx) => {
          await recordBlob(ctx, ref.sha256, ref.size);
          return insertAsset(ctx, {
            sha256: ref.sha256,
            size: ref.size,
            mime: "image/png",
            filename: null,
            alt: null,
            ownerId: page.owner_id,
            spaceId: page.space_id,
            pageId: page.id,
          });
        },
        clock,
      );
    } finally {
      await db.close();
    }
    expect(await verifyServer(start, {}, { fetch: fake.fetch })).toMatchObject({
      ok: true,
      assets: 1,
      blobs: 2,
      rehashed: 2,
      blob_store: "s3",
    });
    const sha = asset.sha256;
    fake.objects.delete(`blobs/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`);
    const report = await verifyServer(start, {}, { fetch: fake.fetch });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([
      {
        sha256: sha,
        problem: "missing",
        kinds: ["asset"],
        versions: [],
        app_versions: [],
        renditions: [],
        assets: [{ id: asset.id, page_id: asset.page_id }],
        exports: [],
      },
    ]);
  });

  it("calls a wrong bucket unavailable instead of reporting every blob missing", async () => {
    const fake = fakeS3(); // only knows the bucket "awiki"
    const data = await tempDir();
    const start = configFor({ data, blobs: blobsUrl("awikii") }, env);
    const db = openSqlite(sqlitePath(start));
    try {
      await migrate(db);
      await seedPages(db, new TestClock(), s3Store(fake), ["one", "two"]);
    } finally {
      await db.close();
    }
    const err = await rejection(verifyServer(start, {}, { fetch: fake.fetch }));
    expect(err.code).toBe("unavailable");
    expect(err.retryable).toBe(true);
    expect(err.details).toEqual({ dependency: "s3" });
    expect(err.message).toMatch(/awikii.*NoSuchBucket/);
    // It stopped at the bucket check: no HEAD for any blob.
    expect(fake.seen.filter((r) => r.method === "HEAD" && r.path.includes("/awikii/"))).toEqual([]);
  });
});

/**
 * The three ways a database can't be used (§18.3): not an awiki database
 * (invalid_argument), damaged (verify_failed), can't be opened now (unavailable).
 */
describe("verifyServer: not an awiki database is invalid_argument (exit 2)", () => {
  it("on a file that isn't SQLite", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    await mkdir(start.blobsDir, { recursive: true });
    await writeFile(sqlitePath(start), "garbage, not a database ".repeat(500));
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("invalid_argument");
    expect(err.retryable).toBe(false);
    expect(err.exitCode).toBe(2);
    expect(err.details).toEqual({ field: "data", reason: "not_a_database" });
    expect(err.message).toMatch(/is not an awiki database: it is not a SQLite database/);
  });

  it("on a SQLite file without a versions table", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    await mkdir(start.blobsDir, { recursive: true });
    const raw = new BetterSqlite3(sqlitePath(start));
    raw.exec("CREATE TABLE notes (x TEXT)");
    raw.close();
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("invalid_argument");
    expect(err.exitCode).toBe(2);
    expect(err.details).toEqual({ field: "data", reason: "no_versions_table" });
  });

  it.skipIf(!PG_URL)("on a Postgres schema without a versions table", async () => {
    const data = await tempDir();
    const schema = `t_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    try {
      // The schema exists but was never migrated; then one that doesn't exist at all.
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.query(`CREATE TABLE ${schema}.notes (x text)`);
      await mkdir(join(data, "blobs"), { recursive: true });
      for (const s of [schema, `${schema}_none`]) {
        const start = configFor(
          { data, databaseUrl: PG_URL as string },
          { AWIKI_DATABASE_SCHEMA: s },
        );
        const err = await rejection(verifyServer(start));
        expect(err.code).toBe("invalid_argument");
        expect(err.exitCode).toBe(2);
        expect(err.details).toEqual({ field: "data", reason: "no_versions_table" });
        expect(err.message).toContain(`Postgres schema ${s}`);
        expect(err.message).not.toContain(PG_URL as string);
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
});

describe("verifyServer: a database that can't be opened now is unavailable (exit 7)", () => {
  it.skipIf(process.getuid?.() === 0)("on a SQLite file this user can't read", async () => {
    const start = await seededDataDir();
    await chmod(sqlitePath(start), 0o000);
    try {
      const err = await rejection(verifyServer(start));
      expect(err.code).toBe("unavailable");
      expect(err.retryable).toBe(true);
      expect(err.exitCode).toBe(7);
      expect(err.details).toEqual({ dependency: "sqlite" });
    } finally {
      await chmod(sqlitePath(start), 0o600);
    }
  });

  it("on a SQLite file another process holds locked", { timeout: 20_000 }, async () => {
    const start = await seededDataDir((raw) => raw.pragma("journal_mode = DELETE"));
    const holder = new BetterSqlite3(sqlitePath(start));
    holder.exec("BEGIN EXCLUSIVE");
    try {
      const err = await rejection(verifyServer(start));
      expect(err.code).toBe("unavailable");
      expect(err.exitCode).toBe(7);
      expect(err.details).toEqual({ dependency: "sqlite" });
      expect(err.message).toMatch(/locked|busy/i);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  });

  it("on a Postgres server that isn't listening", async () => {
    const data = await tempDir();
    await mkdir(join(data, "blobs"), { recursive: true });
    const port = await closedPort();
    const url = `postgres://awiki:secret@127.0.0.1:${port}/awiki`;
    const err = await rejection(verifyServer(configFor({ data, databaseUrl: url })));
    expect(err.code).toBe("unavailable");
    expect(err.exitCode).toBe(7);
    expect(err.details).toEqual({ dependency: "postgres" });
    expect(err.message).not.toContain("secret");
  });
});

describe("verifyServer: a damaged SQLite file is verify_failed (exit 9)", () => {
  it("when the schema page is damaged behind a valid header", async () => {
    const start = await seededDataDir((raw) => raw.pragma("journal_mode = DELETE"));
    const file = sqlitePath(start);
    // Keep the 100-byte "SQLite format 3" header, smash the rest of page 1
    // (sqlite_master's b-tree): a real SQLite file, not readable garbage.
    const header = Buffer.alloc(100);
    const fh = await open(file, "r+");
    try {
      await fh.read(header, 0, 100, 0);
      expect(header.subarray(0, 15).toString()).toBe("SQLite format 3");
      const pageSize = header.readUInt16BE(16);
      await fh.write(Buffer.alloc(pageSize - 100, 0xa5), 0, pageSize - 100, 100);
    } finally {
      await fh.close();
    }
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("verify_failed");
    expect(err.retryable).toBe(false);
    expect(err.exitCode).toBe(9);
    // SQLITE_CORRUPT stopped quick_check itself: nothing was counted.
    expect(err.details).toEqual({
      missing_blobs: null,
      corrupt_blobs: null,
      quick_check_problems: null,
    });
    expect(err.message).toMatch(/damaged database: .*malformed/);
  });

  it("puts quick_check problems in the report and fails it", async () => {
    const start = await seededDataDir((raw) => {
      raw.exec("CREATE TABLE filler (x BLOB)");
      const insert = raw.prepare("INSERT INTO filler VALUES (randomblob(3000))");
      raw.transaction(() => {
        for (let i = 0; i < 200; i++) insert.run();
      })();
    });
    await smashTable(sqlitePath(start), "filler");
    const report = await verifyServer(start);
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([]);
    expect(report.blobs).toBe(3);
    expect(report.quick_check).not.toEqual(["ok"]);
    expect(report.quick_check?.length).toBeGreaterThan(0);
  });

  it("is verify_failed when the damage stops it from reading the versions", async () => {
    const start = await seededDataDir();
    await smashTable(sqlitePath(start), "versions");
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("verify_failed");
    expect(err.retryable).toBe(false);
    expect(err.exitCode).toBe(9);
    expect(err.details).toMatchObject({ missing_blobs: null, corrupt_blobs: null });
    // Either quick_check finished and counted its problems, or SQLITE_CORRUPT stopped it.
    const n = (err.details as { quick_check_problems: number | null }).quick_check_problems;
    if (/quick_check/.test(err.message)) expect(n).toBeGreaterThan(0);
    else expect(n).toBeNull();
    expect(err.message).toMatch(/damaged database: .*(quick_check|malformed)/);
  });
});

describe("classifyPostgresError: a damaged Postgres database is verify_failed (exit 9)", () => {
  for (const code of ["XX001", "XX002"]) {
    it(`on SQLSTATE ${code}`, () => {
      const cause = Object.assign(new Error("invalid page in block 0 of relation"), { code });
      const err = classifyPostgresError("Postgres schema awiki", cause);
      expect(err.code).toBe("verify_failed");
      expect(err.retryable).toBe(false);
      expect(err.exitCode).toBe(9);
      expect(err.details).toEqual({
        missing_blobs: null,
        corrupt_blobs: null,
        quick_check_problems: null,
      });
      expect(err.message).toMatch(/^Postgres schema awiki is a damaged database: invalid page/);
    });
  }
});
