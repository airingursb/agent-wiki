import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAwikiError } from "@awiki/core";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DiskBlobStore } from "../../src/blobs/disk.js";
import { openSqlite } from "../../src/db/connect.js";
import { migrate } from "../../src/db/migrate.js";
import { sqlitePath } from "../../src/start/backup.js";
import { loadStartConfig } from "../../src/start/config.js";
import { verifyServer } from "../../src/start/verify.js";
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

describe("verifyServer on a damaged SQLite file", () => {
  it("calls a file that isn't SQLite internal, not retryable", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    await mkdir(start.blobsDir, { recursive: true });
    await writeFile(sqlitePath(start), "garbage, not a database ".repeat(500));
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("internal");
    expect(err.retryable).toBe(false);
    expect(err.exitCode).toBe(1);
    expect(err.details).toEqual({});
    expect(err.message).toMatch(/not a usable awiki database: file is not a database/);
  });

  it("calls a SQLite file without a versions table internal", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    await mkdir(start.blobsDir, { recursive: true });
    const raw = new BetterSqlite3(sqlitePath(start));
    raw.exec("CREATE TABLE notes (x TEXT)");
    raw.close();
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("internal");
    expect(err.message).toMatch(/no versions table/);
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

  it("is internal when the damage stops it from reading the versions", async () => {
    const start = await seededDataDir();
    await smashTable(sqlitePath(start), "versions");
    const err = await rejection(verifyServer(start));
    expect(err.code).toBe("internal");
    expect(err.message).toMatch(/quick_check|malformed|not a database/);
  });
});
