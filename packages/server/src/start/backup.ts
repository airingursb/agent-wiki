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
import { chmod, link, open, rename, rm, stat } from "node:fs/promises";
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

/**
 * Quotes one argument for a POSIX shell. The printed commands are meant to be
 * pasted, so a path with a space, `;` or `$(…)` must stay one literal word.
 */
export function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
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
    const remote = shellQuote(`<remote>:${start.s3.bucket}${prefix}`);
    return { store: "s3", location, copy: [`rclone copy ${remote} ${shellQuote(dest)}`] };
  }
  return {
    store: "disk",
    location: start.blobsDir,
    copy: [
      `rsync -a ${shellQuote(`${start.blobsDir}/`)} ${shellQuote(`${dest}/`)}`,
      `rclone copy ${shellQuote(start.blobsDir)} ${shellQuote(dest)}`,
    ],
  };
}

function alreadyExists(out: string): AwikiError {
  return new AwikiError("invalid_argument", `${out} already exists.`, {
    hint: "Choose a new file name; a backup never overwrites a file.",
    details: { field: "out", reason: "exists" },
  });
}

/** Removes a temporary database and the journal files SQLite may have left next to it. Exported for tests. */
export async function removeWithSidecars(file: string): Promise<void> {
  await Promise.all(
    ["", "-journal", "-wal", "-shm"].map((suffix) => rm(`${file}${suffix}`, { force: true })),
  );
}

/** Errors meaning "this file system has no hard links", where we fall back to rename. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Moves the finished copy to `out` without ever replacing a file there. A hard
 * link fails with EEXIST atomically, so nothing can appear between the check
 * and the move. File systems without hard links fall back to check-then-rename.
 * Exported for tests.
 */
export async function placeWithoutOverwrite(partial: string, out: string): Promise<void> {
  try {
    await link(partial, out);
    await rm(partial, { force: true });
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") throw alreadyExists(out);
    if (!NO_HARD_LINKS.has(code)) throw err;
  }
  if (existsSync(out)) throw alreadyExists(out);
  await rename(partial, out);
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
  if (existsSync(out)) throw alreadyExists(out);
  const parent = dirname(out);
  const dir = await stat(parent).catch(() => null);
  if (!dir?.isDirectory()) {
    throw new AwikiError("invalid_argument", `The directory ${parent} does not exist.`, {
      hint: "Create it first (mkdir -p) or choose a path in an existing directory; backup does not create directories.",
      details: { field: "out", reason: "parent_missing" },
    });
  }
  // Written under a temporary name and moved into place when complete and
  // checked, so `out` is never a half-written database.
  const partial = join(parent, `.${basename(out)}.${randomBytes(4).toString("hex")}.partial`);
  try {
    // The copy holds password and token hashes and private pages: create it
    // owner-only before any byte is written (chmod again below, in case
    // anything widened the mode on the way).
    await (await open(partial, "wx", 0o600)).close();
    const db = new BetterSqlite3(source, { fileMustExist: true });
    try {
      db.pragma("busy_timeout = 5000");
      // By default better-sqlite3 copies 100 pages per step and yields between
      // steps; a write to the source in between makes SQLite restart the copy,
      // so a busy server could keep it from ever finishing. Asking for all
      // pages in one step (the maximum the progress callback may return) holds
      // a read lock for the whole copy, which always completes.
      await db.backup(partial, { progress: () => 0x7fffffff });
    } finally {
      db.close();
    }
    const copy = new BetterSqlite3(partial, { fileMustExist: true });
    try {
      const check = copy.pragma("quick_check", { simple: true });
      if (check !== "ok") throw new Error(`the copy failed quick_check: ${String(check)}`);
    } finally {
      copy.close();
    }
    await chmod(partial, 0o600);
    await placeWithoutOverwrite(partial, out);
  } catch (err) {
    await removeWithSidecars(partial);
    throw err;
  }
  return {
    source,
    out,
    bytes: (await stat(out)).size,
    blobs: blobCopyCommands(start, out),
  };
}
