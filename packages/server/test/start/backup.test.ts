import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAwikiError } from "@awiki/core";
import { afterEach, describe, expect, it } from "vitest";
import { DiskBlobStore } from "../../src/blobs/disk.js";
import { openSqlite } from "../../src/db/connect.js";
import { migrate } from "../../src/db/migrate.js";
import { backupSqlite, sqlitePath } from "../../src/start/backup.js";
import { loadStartConfig } from "../../src/start/config.js";
import { verifyServer } from "../../src/start/verify.js";
import { TestClock } from "../store/harness.js";
import { seedPages } from "./seed.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "awiki-backup-"));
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

describe("awiki server backup (§18.3)", () => {
  it("copies a live SQLite database online; the copy plus the blobs verifies", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    await mkdir(start.blobsDir, { recursive: true });
    // The "running server": an open connection in WAL mode, writes not checkpointed.
    const live = openSqlite(sqlitePath(start));
    try {
      await migrate(live);
      const clock = new TestClock();
      const blobs = new DiskBlobStore(start.blobsDir);
      const { versions } = await seedPages(live, clock, blobs, ["<p>one</p>", "<p>two</p>"], true);

      const out = join(await tempDir(), "awiki-2026-12-25.sqlite");
      const result = await backupSqlite(start, out);
      expect(result).toMatchObject({ source: sqlitePath(start), out, bytes: expect.any(Number) });
      expect(result.blobs).toEqual({
        store: "disk",
        location: start.blobsDir,
        copy: [
          `rsync -a ${start.blobsDir}/ ${join(out, "..", "awiki-2026-12-25-blobs")}/`,
          `rclone copy ${start.blobsDir} ${join(out, "..", "awiki-2026-12-25-blobs")}`,
        ],
      });
      // No temporary file is left next to it.
      expect(await readdir(join(out, ".."))).toEqual(["awiki-2026-12-25.sqlite"]);

      // Writes after the backup are not in it.
      await seedPages(live, clock, blobs, ["<p>later</p>"]);

      // Restore: the backup as <dir>/awiki.sqlite, with the original blobs.
      const restored = await tempDir();
      await copyFile(out, join(restored, "awiki.sqlite"));
      const report = await verifyServer(
        configFor({ data: restored, blobs: `disk:${start.blobsDir}` }),
      );
      expect(report).toEqual({
        ok: true,
        versions: versions.length,
        blobs: 2,
        rehashed: 2,
        problems: [],
        database: "sqlite",
        blob_store: "disk",
      });
    } finally {
      await live.close();
    }
  });

  it("refuses to overwrite a file", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    const db = openSqlite(sqlitePath(start));
    await migrate(db);
    await db.close();
    const out = join(await tempDir(), "taken.sqlite");
    await writeFile(out, "keep me");
    const err = await rejection(backupSqlite(start, out));
    expect(err.code).toBe("invalid_argument");
    expect(err.details).toEqual({ field: "out", reason: "exists" });
  });

  it("says so when there is no database in the data directory", async () => {
    const start = configFor({ data: await tempDir() });
    const err = await rejection(backupSqlite(start, join(await tempDir(), "b.sqlite")));
    expect(err.code).toBe("not_found");
    expect(err.details).toEqual({ field: "data", reason: "missing" });
  });

  it("refuses Postgres and points at pg_dump", async () => {
    const start = configFor({ data: await tempDir(), databaseUrl: "postgres://db.example/awiki" });
    const err = await rejection(backupSqlite(start, join(await tempDir(), "b.sqlite")));
    expect(err.code).toBe("invalid_argument");
    expect(err.details).toEqual({ field: "database", reason: "postgres" });
    expect(err.hint).toMatch(/pg_dump/);
  });

  it("prints rclone for an S3 blob store", async () => {
    const start = configFor(
      { data: await tempDir(), blobs: "s3://bucket/pre?endpoint=https://s3.example&region=auto" },
      { AWIKI_S3_ACCESS_KEY_ID: "k", AWIKI_S3_SECRET_ACCESS_KEY: "s" },
    );
    const db = openSqlite(sqlitePath(start));
    await migrate(db);
    await db.close();
    const out = join(await tempDir(), "b.sqlite");
    expect((await backupSqlite(start, out)).blobs).toEqual({
      store: "s3",
      location: "s3://bucket/pre",
      copy: [`rclone copy <remote>:bucket/pre ${join(out, "..", "b-blobs")}`],
    });
  });
});

describe("verifyServer", () => {
  it("won't verify a data directory without a database (it would look empty and pass)", async () => {
    const err = await rejection(verifyServer(configFor({ data: await tempDir() })));
    expect(err.code).toBe("not_found");
    expect(err.details).toEqual({ field: "data", reason: "missing" });
  });
});
