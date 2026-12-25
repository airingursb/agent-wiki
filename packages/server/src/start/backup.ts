/**
 * `awiki server backup <out.sqlite>` (§18.3): an online copy of the SQLite
 * database through SQLite's backup API, so it is consistent even while the
 * server is writing. Blobs are not copied: they are content-addressed and
 * immutable, so the operator copies them incrementally (rsync, rclone) after
 * the database, and every blob the backup refers to is already there (I3,
 * §6.6: blobs are written before the row that names them).
 *
 * Postgres is refused: its operators use pg_dump or point-in-time recovery.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AwikiError } from "@awiki/core";
import BetterSqlite3 from "better-sqlite3";
import type { StartConfig } from "./config.js";

/** Where `awiki server` keeps its SQLite database. */
export function sqlitePath(start: Pick<StartConfig, "dataDir">): string {
  return join(start.dataDir, "awiki.sqlite");
}

export interface BackupResult {
  /** The database that was copied. */
  source: string;
  /** The finished backup file. */
  out: string;
  bytes: number;
  /** How to copy the blobs, which the backup does not include. */
  blobs: { store: "disk" | "s3"; location: string; copy: string[] };
}

/** Commands that copy the blob store next to a backup; safe to run at any time (§18.3). */
export function blobCopyCommands(
  start: Pick<StartConfig, "blobsDir" | "s3">,
  out: string,
): BackupResult["blobs"] {
  const dest = join(dirname(out), `${basename(out).replace(/\.sqlite$/, "")}-blobs`);
  if (start.s3) {
    const prefix = start.s3.prefix ? `/${start.s3.prefix}` : "";
    const location = `s3://${start.s3.bucket}${prefix}`;
    return {
      store: "s3",
      location,
      copy: [`rclone copy <remote>:${start.s3.bucket}${prefix} ${dest}`],
    };
  }
  return {
    store: "disk",
    location: start.blobsDir,
    copy: [`rsync -a ${start.blobsDir}/ ${dest}/`, `rclone copy ${start.blobsDir} ${dest}`],
  };
}

export async function backupSqlite(start: StartConfig, out: string): Promise<BackupResult> {
  if (start.databaseUrl) {
    throw new AwikiError("invalid_argument", "awiki server backup only copies SQLite databases.", {
      hint: "This server uses Postgres: back it up with pg_dump or your provider's point-in-time recovery, and turn on bucket versioning for S3 blobs (§18.3).",
      next: ['pg_dump --format=custom --file awiki.dump "$AWIKI_DATABASE_URL"'],
      details: { field: "database", reason: "postgres" },
    });
  }
  const source = sqlitePath(start);
  if (!existsSync(source)) {
    throw new AwikiError("not_found", `No database at ${source}.`, {
      hint: "Pass the server's data directory with --data (or AWIKI_DATA / the config file).",
      details: { field: "data", reason: "missing" },
    });
  }
  if (existsSync(out)) {
    throw new AwikiError("invalid_argument", `${out} already exists.`, {
      hint: "Choose a new file name; a backup never overwrites a file.",
      details: { field: "out", reason: "exists" },
    });
  }
  // Written under a temporary name and renamed when complete and checked, so
  // `out` is never a half-written database.
  const partial = join(dirname(out), `.${basename(out)}.${randomBytes(4).toString("hex")}.partial`);
  const db = new BetterSqlite3(source, { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    await db.backup(partial);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  } finally {
    db.close();
  }
  try {
    const copy = new BetterSqlite3(partial, { fileMustExist: true });
    try {
      const check = copy.pragma("quick_check", { simple: true });
      if (check !== "ok") throw new Error(`the copy failed quick_check: ${String(check)}`);
    } finally {
      copy.close();
    }
    if (existsSync(out)) {
      throw new AwikiError("invalid_argument", `${out} appeared while the backup ran.`, {
        details: { field: "out", reason: "exists" },
      });
    }
    await rename(partial, out);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  return {
    source,
    out,
    bytes: (await stat(out)).size,
    blobs: blobCopyCommands(start, out),
  };
}
