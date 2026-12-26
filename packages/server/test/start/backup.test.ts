import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAwikiError } from "@awiki/core";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DiskBlobStore } from "../../src/blobs/disk.js";
import { openSqlite } from "../../src/db/connect.js";
import { migrate } from "../../src/db/migrate.js";
import {
  backupSqlite,
  blobCopyCommands,
  placeWithoutOverwrite,
  removeWithSidecars,
  shellQuote,
  sqlitePath,
} from "../../src/start/backup.js";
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
          `rsync -a '${start.blobsDir}/' '${join(out, "..", "awiki-2026-12-25-blobs")}/'`,
          `rclone copy '${start.blobsDir}' '${join(out, "..", "awiki-2026-12-25-blobs")}'`,
        ],
      });
      // No temporary file is left next to it.
      expect(await readdir(join(out, ".."))).toEqual(["awiki-2026-12-25.sqlite"]);
      // It holds password and token hashes and private pages: owner-only.
      expect((await stat(out)).mode & 0o777).toBe(0o600);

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
        renditions: 0,
        assets: 0,
        blobs: 2,
        rehashed: 2,
        problems: [],
        database: "sqlite",
        blob_store: "disk",
        quick_check: ["ok"],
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
      copy: [`rclone copy '<remote>:bucket/pre' '${join(out, "..", "b-blobs")}'`],
    });
  });

  it("refuses an output directory that doesn't exist, and doesn't create it", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    const db = openSqlite(sqlitePath(start));
    await migrate(db);
    await db.close();
    const parent = join(await tempDir(), "not", "there");
    const err = await rejection(backupSqlite(start, join(parent, "b.sqlite")));
    expect(err.code).toBe("invalid_argument");
    expect(err.details).toEqual({ field: "out", reason: "parent_missing" });
    expect(existsSync(parent)).toBe(false);
  });

  it("finishes while the server keeps writing (one-step copy)", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    const live = openSqlite(sqlitePath(start));
    await migrate(live);
    await live.close();
    // A second, raw connection that writes on every turn of the event loop. With
    // better-sqlite3's default 100 pages per step, each write restarts the copy
    // and the backup never finishes; it must finish in one step.
    const writer = new BetterSqlite3(sqlitePath(start));
    writer.pragma("journal_mode = WAL");
    writer.exec("CREATE TABLE churn (x BLOB)");
    const insert = writer.prepare("INSERT INTO churn VALUES (randomblob(4000))");
    writer.transaction(() => {
      for (let i = 0; i < 1500; i++) insert.run();
    })();
    let writing = true;
    let writes = 0;
    const tick = () => {
      if (!writing) return;
      insert.run();
      writes += 1;
      setImmediate(tick);
    };
    tick();
    try {
      const out = join(await tempDir(), "busy.sqlite");
      const result = await backupSqlite(start, out);
      expect(result.bytes).toBeGreaterThan(1500 * 4000);
    } finally {
      writing = false;
      writer.close();
    }
    expect(writes).toBeGreaterThan(0);
  }, 15_000);

  it("never replaces a file that appears at the last moment; the temporary file is removed", async () => {
    const dir = await tempDir();
    const partial = join(dir, ".x.partial");
    const out = join(dir, "x.sqlite");
    await writeFile(partial, "new");
    await writeFile(out, "someone else's");
    const err = await rejection(placeWithoutOverwrite(partial, out));
    expect(err.details).toEqual({ field: "out", reason: "exists" });
    expect(await readFile(out, "utf8")).toBe("someone else's");
    // backupSqlite removes the partial and its sidecars when placing fails.
    await writeFile(`${partial}-journal`, "j");
    await writeFile(`${partial}-wal`, "w");
    await removeWithSidecars(partial);
    expect((await readdir(dir)).sort()).toEqual(["x.sqlite"]);
  });

  it("leaves no temporary files when the copy fails", async () => {
    const data = await tempDir();
    const start = configFor({ data });
    await writeFile(sqlitePath(start), "this is not a database ".repeat(200));
    const outDir = await tempDir();
    await expect(backupSqlite(start, join(outDir, "b.sqlite"))).rejects.toThrow();
    expect(await readdir(outDir)).toEqual([]);
  });
});

describe("blobCopyCommands quoting", () => {
  const nasty = "/tmp/it's a dir; $(touch pwned) `id`";
  it("single-quotes every argument, so a pasted command sees each path as one word", () => {
    const out = join(nasty, "back up.sqlite");
    const disk = blobCopyCommands({ blobsDir: join(nasty, "blobs"), s3: null }, out);
    const s3 = blobCopyCommands(
      {
        blobsDir: "",
        s3: {
          bucket: "b",
          prefix: "p q'r",
          endpoint: "https://s3.example",
          region: "auto",
          credentials: { accessKeyId: "k", secretAccessKey: "s" },
        },
      },
      out,
    );
    const dest = join(nasty, "back up-blobs");
    // Swap the program for one that prints its arguments, and let a real
    // shell split the line.
    const argv = (cmd: string, program: string) =>
      execFileSync("sh", ["-c", cmd.replace(program, "printf '%s\\n'")], {
        encoding: "utf8",
      }).split("\n");
    expect(argv(disk.copy[0] as string, "rsync")).toEqual([
      "-a",
      `${join(nasty, "blobs")}/`,
      `${dest}/`,
      "",
    ]);
    expect(argv(disk.copy[1] as string, "rclone")).toEqual([
      "copy",
      join(nasty, "blobs"),
      dest,
      "",
    ]);
    expect(argv(s3.copy[0] as string, "rclone")).toEqual(["copy", "<remote>:b/p q'r", dest, ""]);
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});

describe("verifyServer", () => {
  it("won't verify a data directory without a database (it would look empty and pass)", async () => {
    const err = await rejection(verifyServer(configFor({ data: await tempDir() })));
    expect(err.code).toBe("not_found");
    expect(err.details).toEqual({ field: "data", reason: "missing" });
  });
});
