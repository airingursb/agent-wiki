import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Applies the migrations to a fresh SQLite database and, when
 * AWIKI_TEST_PG_URL is set (CI), to a fresh Postgres schema, then checks the
 * constraints the design relies on and that both engines agree on the shape.
 * The real runner lands with `awiki server`; this only proves the SQL.
 */

type Dialect = "sqlite" | "pg";
const DIR = join(import.meta.dirname, "..", "migrations");

function migrationFiles(dialect: Dialect): string[] {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".sql"));
  const own = (f: string) => !/\.(sqlite|pg)\.sql$/.test(f) || f.endsWith(`.${dialect}.sql`);
  // Portable file before the dialect file of the same number.
  const rank = (f: string) => `${f.slice(0, 4)}-${/\.(sqlite|pg)\.sql$/.test(f) ? 1 : 0}-${f}`;
  return files.filter(own).sort((a, b) => rank(a).localeCompare(rank(b)));
}

describe("migration files", () => {
  const all = readdirSync(DIR).filter((f) => f.endsWith(".sql"));

  it("are named NNNN_name[.sqlite|.pg].sql", () => {
    for (const f of all) expect(f).toMatch(/^\d{4}_[a-z0-9_]+(\.sqlite|\.pg)?\.sql$/);
  });

  it("come in sqlite/pg pairs when dialect-specific", () => {
    for (const f of all.filter((f) => f.endsWith(".sqlite.sql"))) {
      expect(all).toContain(f.replace(/\.sqlite\.sql$/, ".pg.sql"));
    }
    for (const f of all.filter((f) => f.endsWith(".pg.sql"))) {
      expect(all).toContain(f.replace(/\.pg\.sql$/, ".sqlite.sql"));
    }
  });
});

/** Minimal portable fixtures: one user, their personal space, one page with v1. */
const T = 1_766_000_000_000; // ms timestamps must not fit in 32 bits
const SEED = [
  `INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('usr_alice0000000', 'alice', 'Alice', 'member', ${T})`,
  `INSERT INTO spaces (id, name, title, kind, owner_id, created_at) VALUES ('sp_alice00000000', 'alice', 'Alice', 'personal', 'usr_alice0000000', ${T})`,
  `INSERT INTO blobs (sha256, size, created_at) VALUES ('${"a".repeat(64)}', 5, ${T})`,
  `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, live_number, created_at, updated_at) VALUES ('pg_page00000000', 'sp_alice00000000', 'q4', 'Q4', 'html', 'usr_alice0000000', 'private', 1, ${T}, ${T})`,
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_v1v1v1v1v1v1', 'pg_page00000000', 1, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
];

/** Statements that must each be rejected by a constraint. */
const REJECTED: Record<string, string> = {
  "version number reused (I1)": `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_dupdupdupdup', 'pg_page00000000', 1, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  "version body not in blobs (I3)": `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_noblobnoblob', 'pg_page00000000', 2, 'html', 'Q4', '${"b".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  "password page without hash (I4)": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_pw0000000000', 'sp_alice00000000', 'pw', 'Pw', 'html', 'usr_alice0000000', 'password', ${T}, ${T})`,
  "hash on a non-password page (I4)": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, password_hash, created_at, updated_at) VALUES ('pg_pw0000000001', 'sp_alice00000000', 'pw', 'Pw', 'html', 'usr_alice0000000', 'public', 'x', ${T}, ${T})`,
  "second personal space (I7)": `INSERT INTO spaces (id, name, title, kind, owner_id, created_at) VALUES ('sp_alice00000001', 'alice2', 'Alice', 'personal', 'usr_alice0000000', ${T})`,
  "duplicate slug in a space": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_dup0000000000', 'sp_alice00000000', 'q4', 'Q4', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  "unknown visibility": `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_vis0000000000', 'sp_alice00000000', 'v', 'V', 'html', 'usr_alice0000000', 'secret', ${T}, ${T})`,
  "unknown grant scope": `INSERT INTO grants (page_id, user_id, scope, granted_by, created_at) VALUES ('pg_page00000000', 'usr_alice0000000', 'manage', 'usr_alice0000000', ${T})`,
  "grant for a missing user": `INSERT INTO grants (page_id, user_id, scope, granted_by, created_at) VALUES ('pg_page00000000', 'usr_nobody000000', 'read', 'usr_alice0000000', ${T})`,
  "handle reused": `INSERT INTO users (id, handle, display_name, created_at) VALUES ('usr_alice0000001', 'alice', 'Alice 2', ${T})`,
};

type Columns = Record<string, string[]>;

describe("migrations on SQLite", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");

  beforeAll(() => {
    for (const f of migrationFiles("sqlite")) db.exec(readFileSync(join(DIR, f), "utf8"));
    for (const s of SEED) db.exec(s);
  });
  afterAll(() => db.close());

  it("keeps ms timestamps exact", () => {
    const row = db.prepare("SELECT created_at FROM users").get() as { created_at: number };
    expect(row.created_at).toBe(T);
  });

  it.each(Object.entries(REJECTED))("rejects %s", (_name, sql) => {
    expect(() => db.exec(sql)).toThrow();
  });

  it("gives events increasing sequence numbers", () => {
    for (const id of ["ev_aaaaaaaaaaaa", "ev_bbbbbbbbbbbb"]) {
      db.exec(
        `INSERT INTO events (id, type, payload, created_at) VALUES ('${id}', 'page.published', '{}', ${T})`,
      );
    }
    const rows = db.prepare("SELECT seq FROM events ORDER BY id").all() as { seq: number }[];
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
  });
});

function sqliteColumns(): Columns {
  const db = new DatabaseSync(":memory:");
  for (const f of migrationFiles("sqlite")) db.exec(readFileSync(join(DIR, f), "utf8"));
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const out: Columns = {};
  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
    out[name] = cols.map((c) => c.name).sort();
  }
  db.close();
  return out;
}

const PG_URL = process.env.AWIKI_TEST_PG_URL;

describe.skipIf(!PG_URL)("migrations on Postgres", () => {
  const client = new pg.Client({ connectionString: PG_URL });
  const schema = `awiki_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  beforeAll(async () => {
    await client.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    for (const f of migrationFiles("pg")) await client.query(readFileSync(join(DIR, f), "utf8"));
    for (const s of SEED) await client.query(s);
  });
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  it("keeps ms timestamps exact", async () => {
    const { rows } = await client.query("SELECT created_at::text AS t FROM users");
    expect(rows[0].t).toBe(String(T));
  });

  it.each(Object.entries(REJECTED))("rejects %s", async (_name, sql) => {
    await expect(client.query(sql)).rejects.toThrow();
  });

  it("enables row level security on every table (D29)", async () => {
    const { rows } = await client.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind = 'r' AND NOT c.relrowsecurity`,
      [schema],
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  it("denies rows to roles other than the owner, but not to the owner", async () => {
    const role = `${schema}_api`;
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
    try {
      await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
      await client.query(`SET ROLE ${role}`);
      const asApi = await client.query("SELECT count(*)::int AS n FROM users");
      await client.query("RESET ROLE");
      const asOwner = await client.query("SELECT count(*)::int AS n FROM users");
      expect(asApi.rows[0].n).toBe(0);
      expect(asOwner.rows[0].n).toBe(1);
    } finally {
      await client.query("RESET ROLE");
      await client.query(`DROP OWNED BY ${role}`);
      await client.query(`DROP ROLE ${role}`);
    }
  });

  it("has the same tables and columns as SQLite", async () => {
    const { rows } = await client.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1",
      [schema],
    );
    const cols: Columns = {};
    for (const r of rows) cols[r.table_name] = [...(cols[r.table_name] ?? []), r.column_name];
    for (const k of Object.keys(cols)) cols[k]?.sort();
    expect(cols).toEqual(sqliteColumns());
  });
});
