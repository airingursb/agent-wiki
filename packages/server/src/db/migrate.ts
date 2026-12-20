/**
 * Migration runner (§18.5, migrations/README.md).
 *
 * - Files `NNNN_name.sql` run on both engines; `NNNN_name.sqlite.sql` /
 *   `NNNN_name.pg.sql` only on theirs. Within one number the portable file
 *   runs first. A migration's id is its file name without the dialect suffix.
 * - Applied ids are recorded in `awiki_migrations`; each migration runs in its
 *   own transaction together with its record.
 * - Concurrent starters: SQLite takes `BEGIN IMMEDIATE` per migration and
 *   re-checks; Postgres holds a session advisory lock for the whole run.
 * - Postgres runs on a direct connection with `search_path` set to the awiki
 *   schema (created if missing), so the unqualified migration SQL lands there.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import pg from "pg";
import type { Db, Dialect } from "./connect.js";
import { pgTypeParser } from "./connect.js";

/** `packages/server/migrations`, from both `src/db` and `dist/db`. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

export interface MigrationFile {
  id: string;
  file: string;
}

const DIALECT_SUFFIX = /\.(sqlite|pg)\.sql$/;

/** The files that apply to `dialect`, in order. */
export function listMigrations(dialect: Dialect, dir = MIGRATIONS_DIR): MigrationFile[] {
  const rank = (f: string) => `${f.slice(0, 4)}-${DIALECT_SUFFIX.test(f) ? 1 : 0}-${f}`;
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+(\.sqlite|\.pg)?\.sql$/.test(f))
    .filter((f) => !DIALECT_SUFFIX.test(f) || f.endsWith(`.${dialect}.sql`))
    .sort((a, b) => rank(a).localeCompare(rank(b)))
    .map((file) => ({ id: file.replace(DIALECT_SUFFIX, "").replace(/\.sql$/, ""), file }));
}

const TABLE_SQL = `CREATE TABLE IF NOT EXISTS awiki_migrations (
  id          TEXT NOT NULL,
  file        TEXT NOT NULL,
  applied_at  BIGINT NOT NULL,
  PRIMARY KEY (id, file)
)`;

/** Applies pending migrations. Returns the files applied, in order. */
export async function migrate(db: Db, options: { dir?: string; now?: () => number } = {}) {
  const files = listMigrations(db.dialect, options.dir);
  const now = options.now ?? Date.now;
  return db.dialect === "sqlite"
    ? migrateSqlite(db, files, options.dir ?? MIGRATIONS_DIR, now)
    : migratePostgres(db, files, options.dir ?? MIGRATIONS_DIR, now);
}

async function migrateSqlite(
  db: Db,
  files: MigrationFile[],
  dir: string,
  now: () => number,
): Promise<string[]> {
  await db.execScript(TABLE_SQL);
  const applied: string[] = [];
  for (const m of files) {
    // Kysely and execScript share the one better-sqlite3 connection, so this
    // is a single transaction; IMMEDIATE takes the write lock before the check.
    await db.execScript("BEGIN IMMEDIATE");
    try {
      const done = await sql`SELECT 1 FROM awiki_migrations WHERE file = ${m.file}`.execute(
        db.kysely,
      );
      if (done.rows.length === 0) {
        await db.execScript(readFileSync(join(dir, m.file), "utf8"));
        await sql`INSERT INTO awiki_migrations (id, file, applied_at) VALUES (${m.id}, ${m.file}, ${now()})`.execute(
          db.kysely,
        );
        applied.push(m.file);
      }
      await db.execScript("COMMIT");
    } catch (err) {
      await db.execScript("ROLLBACK");
      throw err;
    }
  }
  return applied;
}

async function migratePostgres(
  db: Db,
  files: MigrationFile[],
  dir: string,
  now: () => number,
): Promise<string[]> {
  const schema = db.schema as string;
  const client = new pg.Client({
    ...(db.directConfig ?? { connectionString: db.directUrl as string }),
    types: { getTypeParser: pgTypeParser },
  });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('awiki.migrations'))");
    // CREATE SCHEMA IF NOT EXISTS needs CREATE on the database even when the
    // schema exists, which a role that only owns a pre-created schema lacks
    // (a dedicated role on a shared Supabase project, docs/deploy/supabase.md).
    const existing = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if (existing.rowCount === 0) await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(TABLE_SQL);
    await client.query("ALTER TABLE awiki_migrations ENABLE ROW LEVEL SECURITY"); // D29
    const { rows } = await client.query<{ file: string }>("SELECT file FROM awiki_migrations");
    const done = new Set(rows.map((r) => r.file));
    for (const m of files) {
      if (done.has(m.file)) continue;
      const sql = readFileSync(join(dir, m.file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO awiki_migrations (id, file, applied_at) VALUES ($1, $2, $3)",
          [m.id, m.file, now()],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
      applied.push(m.file);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('awiki.migrations'))").catch(() => {});
    await client.end();
  }
  return applied;
}
