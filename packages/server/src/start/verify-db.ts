/**
 * Why `awiki server verify` couldn't use a database (§18.3). Three kinds, so
 * an operator and an agent know what to do next:
 *
 * 1. Not an awiki database at all: not SQLite (`SQLITE_NOTADB`), or no
 *    `versions` table (SQLite or Postgres). The `--data` / `--database-url`
 *    given is wrong: `invalid_argument`, `details.field: "data"`.
 * 2. An awiki database that is damaged (`SQLITE_CORRUPT`, a failing
 *    `PRAGMA quick_check`, Postgres `XX001`/`XX002`): a verdict on the backup,
 *    the same kind as a missing blob, `verify_failed` (exit 9).
 * 3. It couldn't be opened or read right now (permissions, locks, I/O, the
 *    Postgres server down): not a verdict, `unavailable` (exit 7, retryable),
 *    `details.dependency` names the database.
 *
 * Anything not recognised as kind 1 or 2 is kind 3: running again (after
 * fixing access) is the only safe advice when we can't tell.
 */
import { AwikiError, isAwikiError } from "@awiki/core";
import BetterSqlite3 from "better-sqlite3";
import { sql } from "kysely";
import pg from "pg";
import type { Db } from "../db/connect.js";

export type DbDependency = "sqlite" | "postgres";

/** Kind 1: the file or schema given is not an awiki database. */
export function notAnAwikiDatabase(
  where: string,
  reason: "not_a_database" | "no_versions_table",
): AwikiError {
  const why =
    reason === "not_a_database" ? "it is not a SQLite database" : "it has no versions table";
  return new AwikiError("invalid_argument", `${where} is not an awiki database: ${why}.`, {
    hint: "Point --data at the directory holding the restored awiki.sqlite (or --database-url at the restored awiki database), then verify again.",
    details: { field: "data", reason },
  });
}

/**
 * Kind 2: an awiki database, but damaged. Not retryable: it is a verdict on the
 * backup. The versions couldn't be read, so no blob was checked (null counts);
 * `quickCheckProblems` is null when quick_check didn't finish (or on Postgres).
 */
export function damagedDatabase(
  where: string,
  why: string,
  quickCheckProblems: number | null = null,
): AwikiError {
  return new AwikiError("verify_failed", `${where} is a damaged database: ${why}`, {
    hint: "The backup is damaged. Restore another backup and verify again.",
    details: {
      missing_blobs: null,
      corrupt_blobs: null,
      quick_check_problems: quickCheckProblems,
    },
  });
}

/** Kind 3: couldn't open or read it now. Retryable once access is fixed. */
export function databaseUnavailable(
  where: string,
  dependency: DbDependency,
  err: unknown,
): AwikiError {
  return new AwikiError("unavailable", `Can't read the database ${where}: ${message(err)}`, {
    hint:
      dependency === "sqlite"
        ? "Check that the file is readable and writable by this user and not locked by another process; nothing was verified."
        : "Check --database-url (host, credentials, schema permissions) and that Postgres is up; nothing was verified.",
    details: { dependency },
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Thrown by better-sqlite3 or by Postgres itself (as opposed to the blob store). */
export function isDbError(err: unknown): boolean {
  return (err as Error | null)?.name === "SqliteError" || err instanceof pg.DatabaseError;
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/** Sorts an error thrown by better-sqlite3 (or fs) while reading `file` into the three kinds. */
export function classifySqliteError(file: string, err: unknown): AwikiError {
  if (isAwikiError(err)) return err;
  const code = errCode(err);
  if (code === "SQLITE_NOTADB") return notAnAwikiDatabase(file, "not_a_database");
  // Extended codes too: SQLITE_CORRUPT_VTAB, SQLITE_CORRUPT_INDEX, …
  if (code.startsWith("SQLITE_CORRUPT")) return damagedDatabase(file, `${message(err)}.`);
  return databaseUnavailable(file, "sqlite", err);
}

/** The same for node-postgres errors (SQLSTATE in `code`, or a socket error code). */
export function classifyPostgresError(where: string, err: unknown): AwikiError {
  if (isAwikiError(err)) return err;
  const code = errCode(err);
  if (code === "42P01") return notAnAwikiDatabase(where, "no_versions_table");
  if (code === "XX001" || code === "XX002") return damagedDatabase(where, `${message(err)}.`);
  return databaseUnavailable(where, "postgres", err);
}

/**
 * Runs `PRAGMA quick_check` on a SQLite file and makes sure it holds an awiki
 * schema. Returns the quick_check lines (`["ok"]` when sound); throws one of
 * the three kinds when the file can't be used at all.
 */
export function checkSqliteFile(file: string): string[] {
  let raw: BetterSqlite3.Database | null = null;
  try {
    raw = new BetterSqlite3(file, { fileMustExist: true });
    raw.pragma("busy_timeout = 5000");
    const lines = (raw.pragma("quick_check") as { quick_check: string }[]).map(
      (r) => r.quick_check,
    );
    const versions = raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'versions'")
      .get();
    // A damaged file may have lost the table from the schema: that is kind 2,
    // which the failing quick_check already reports.
    const sound = lines.length === 1 && lines[0] === "ok";
    if (!versions && sound) throw notAnAwikiDatabase(file, "no_versions_table");
    return lines;
  } catch (err) {
    throw classifySqliteError(file, err);
  } finally {
    raw?.close();
  }
}

/** Makes sure the Postgres schema holds a versions table; connection problems are kind 3. */
export async function checkPostgres(db: Db, where: string): Promise<void> {
  let found: boolean;
  try {
    // pg_catalog, not information_schema: the latter hides tables this role
    // has no privileges on, which would turn kind 3 into kind 1.
    const r = await sql<{ n: number }>`
      select count(*)::int as n from pg_catalog.pg_class c
      join pg_catalog.pg_namespace s on s.oid = c.relnamespace
      where s.nspname = ${db.schema} and c.relname = 'versions'
        and c.relkind in ('r', 'p')`.execute(db.kysely);
    found = Number(r.rows[0]?.n ?? 0) > 0;
  } catch (err) {
    throw classifyPostgresError(where, err);
  }
  if (!found) throw notAnAwikiDatabase(where, "no_versions_table");
}
