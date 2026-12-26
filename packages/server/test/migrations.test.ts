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
  // The §7.3 create transaction: page at live_number 0, then v1, then the live pointer.
  `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_page00000000', 'sp_alice00000000', 'q4', 'Q4', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_v1v1v1v1v1v1', 'pg_page00000000', 1, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  `UPDATE pages SET live_version_id = 'v_v1v1v1v1v1v1', live_number = 1 WHERE id = 'pg_page00000000'`,
  // A second page with its own v1, for cross-page checks.
  `INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, created_at, updated_at) VALUES ('pg_other0000000', 'sp_alice00000000', 'other', 'Other', 'html', 'usr_alice0000000', 'private', ${T}, ${T})`,
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, created_at) VALUES ('v_o1o1o1o1o1o1', 'pg_other0000000', 1, 'html', 'Other', '${"a".repeat(64)}', 5, 'usr_alice0000000', ${T})`,
  // v2 based on v1 of the same page: accepted.
  `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, base_version_id, created_at) VALUES ('v_v2v2v2v2v2v2', 'pg_page00000000', 2, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', 'v_v1v1v1v1v1v1', ${T})`,
  // An approved, unconsumed CLI login.
  `INSERT INTO cli_logins (poll_hash, code, requested_scopes, user_id, scopes, created_at, expires_at, approved_at) VALUES ('${"c".repeat(64)}', 'ABCD-EFGH', '["read","write"]', 'usr_alice0000000', '["read"]', ${T}, ${T + 600_000}, ${T})`,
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
  "NULL user id": `INSERT INTO users (id, handle, display_name, created_at) VALUES (NULL, 'nobody', 'Nobody', ${T})`,
  "NULL blob sha256": `INSERT INTO blobs (sha256, size, created_at) VALUES (NULL, 1, ${T})`,
  "NULL poll hash": `INSERT INTO cli_logins (poll_hash, code, requested_scopes, created_at, expires_at) VALUES (NULL, 'ZZZZ-ZZZZ', '[]', ${T}, ${T})`,
  "base version from another page": `INSERT INTO versions (id, page_id, number, kind, title, body_sha256, body_size, author_id, base_version_id, created_at) VALUES ('v_xpagexpagexp', 'pg_page00000000', 3, 'html', 'Q4', '${"a".repeat(64)}', 5, 'usr_alice0000000', 'v_o1o1o1o1o1o1', ${T})`,
  "live number without a live version": `UPDATE pages SET live_number = 1 WHERE id = 'pg_other0000000'`,
  "live version with live number 0": `UPDATE pages SET live_version_id = 'v_o1o1o1o1o1o1' WHERE id = 'pg_other0000000'`,
  "CLI login both approved and denied": `UPDATE cli_logins SET denied_at = ${T}`,
  "CLI login approved without scopes": `UPDATE cli_logins SET scopes = NULL`,
  "CLI login consumed without a token": `UPDATE cli_logins SET consumed_at = ${T}`,
  "handle reused": `INSERT INTO users (id, handle, display_name, created_at) VALUES ('usr_alice0000001', 'alice', 'Alice 2', ${T})`,
};

/** Foreign-key columns that page purge deletes through, each leading its own index (0015, #162; 0016). */
const FK_INDEXES: Record<string, [table: string, column: string]> = {
  comments_parent: ["comments", "parent_id"],
  comments_anchor_version: ["comments", "anchor_version_id"],
  handoffs_page: ["handoffs", "page_id"],
  handoffs_result_version: ["handoffs", "result_version_id"],
  search_chunks_version: ["search_chunks", "version_id"],
  search_pages_version: ["search_pages", "version_id"],
  page_vectors_version: ["page_vectors", "version_id"],
  version_assets_asset: ["version_assets", "asset_id"],
};

/** table → sorted "column" or "column NOT NULL" entries. */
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
    expect(typeof row.created_at).toBe("number");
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

  it.each(Object.entries(FK_INDEXES))("indexes %s on its foreign key", (name, [table, column]) => {
    const owner = db
      .prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(name) as { tbl_name: string } | undefined;
    expect(owner?.tbl_name).toBe(table);
    const cols = db.prepare(`PRAGMA index_info(${name})`).all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual([column]);
  });
});

/** All but `search_fts` and its shadow tables: SQLite's full-text index is a table, Postgres's isn't. */
function sqliteColumns(): Columns {
  const db = new DatabaseSync(":memory:");
  for (const f of migrationFiles("sqlite")) db.exec(readFileSync(join(DIR, f), "utf8"));
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_fts%'",
    )
    .all() as { name: string }[];
  const out: Columns = {};
  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    // An INTEGER PRIMARY KEY is the rowid and can never be NULL, whatever notnull says.
    out[name] = cols.map((c) => `${c.name}${c.notnull ? " NOT NULL" : ""}`).sort();
  }
  db.close();
  return out;
}

const PG_URL = process.env.AWIKI_TEST_PG_URL;

/**
 * node-postgres returns int8 (BIGINT) as a string by default; SQLite returns a
 * number. The server's Postgres connection must install this parser so both
 * engines give the API integers (README "Portable subset").
 */
const INT8_OID = 20;
function getTypeParser(oid: number, format?: "text" | "binary") {
  if (oid === INT8_OID) {
    return (v: string) => {
      const n = Number(v);
      if (!Number.isSafeInteger(n)) throw new Error(`int8 ${v} is not a safe integer`);
      return n;
    };
  }
  return pg.types.getTypeParser(oid, format);
}

describe.skipIf(!PG_URL)("migrations on Postgres", () => {
  const client = new pg.Client({ connectionString: PG_URL, types: { getTypeParser } });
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

  it("reads BIGINT back as exact numbers with the int8 parser", async () => {
    const { rows } = await client.query("SELECT users.created_at, blobs.size FROM users, blobs");
    expect(rows[0]).toEqual({ created_at: T, size: 5 });
  });

  it.each(Object.entries(REJECTED))("rejects %s", async (_name, sql) => {
    await expect(client.query(sql)).rejects.toThrow();
  });

  it.each(Object.entries(FK_INDEXES))(
    "indexes %s on its foreign key",
    async (name, [table, column]) => {
      const { rows } = await client.query(
        `SELECT t.relname AS table, array_agg(a.attname ORDER BY k.ord)::text[] AS columns
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_class t ON t.oid = x.indrelid
         JOIN pg_namespace n ON n.oid = i.relnamespace
         CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
         WHERE n.nspname = $1 AND i.relname = $2
         GROUP BY t.relname`,
        [schema, name],
      );
      expect(rows).toEqual([{ table, columns: [column] }]);
    },
  );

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

  it("has the same tables, columns and nullability as SQLite", async () => {
    const { rows } = await client.query(
      "SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1",
      [schema],
    );
    const cols: Columns = {};
    for (const r of rows) {
      const col = `${r.column_name}${r.is_nullable === "NO" ? " NOT NULL" : ""}`;
      cols[r.table_name] = [...(cols[r.table_name] ?? []), col];
    }
    for (const k of Object.keys(cols)) cols[k]?.sort();
    expect(cols).toEqual(sqliteColumns());
  });
});
