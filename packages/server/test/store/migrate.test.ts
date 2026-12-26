import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { TABLES } from "../../src/db/schema.js";
import { listMigrations, MIGRATIONS_DIR, migrate, openSqlite } from "../../src/index.js";
import { ENGINES, useDb } from "./harness.js";

describe("listMigrations", () => {
  it("picks the dialect's files, portable file first within a number", () => {
    const sqlite = listMigrations("sqlite").map((m) => m.file);
    const pg = listMigrations("pg").map((m) => m.file);
    expect(sqlite).toEqual([
      "0001_init.sql",
      "0002_events.sqlite.sql",
      "0003_row_security.sqlite.sql",
      "0004_accounts.sql",
      "0004_accounts.sqlite.sql",
      "0005_folders.sql",
      "0005_folders.sqlite.sql",
      "0006_comments.sql",
      "0006_comments.sqlite.sql",
      "0007_avatars.sql",
      "0007_avatars.sqlite.sql",
      "0008_space_avatars.sql",
      "0009_subscriptions.sql",
      "0009_subscriptions.sqlite.sql",
      "0010_handoffs.sql",
      "0010_handoffs.sqlite.sql",
      "0011_sharing.sql",
      "0011_sharing.sqlite.sql",
      "0012_search.sql",
      "0012_search.sqlite.sql",
      "0013_notifications.sql",
      "0014_page_vectors.sql",
      "0014_page_vectors.sqlite.sql",
      "0015_fk_indexes.sql",
      "0016_assets.sql",
      "0016_assets.sqlite.sql",
      "0017_apps.sql",
      "0017_apps.sqlite.sql",
      "0018_exports.sql",
      "0018_exports.sqlite.sql",
    ]);
    expect(pg).toEqual([
      "0001_init.sql",
      "0002_events.pg.sql",
      "0003_row_security.pg.sql",
      "0004_accounts.sql",
      "0004_accounts.pg.sql",
      "0005_folders.sql",
      "0005_folders.pg.sql",
      "0006_comments.sql",
      "0006_comments.pg.sql",
      "0007_avatars.sql",
      "0007_avatars.pg.sql",
      "0008_space_avatars.sql",
      "0009_subscriptions.sql",
      "0009_subscriptions.pg.sql",
      "0010_handoffs.sql",
      "0010_handoffs.pg.sql",
      "0011_sharing.sql",
      "0011_sharing.pg.sql",
      "0012_search.sql",
      "0012_search.pg.sql",
      "0013_notifications.sql",
      "0014_page_vectors.sql",
      "0014_page_vectors.pg.sql",
      "0015_fk_indexes.sql",
      "0016_assets.sql",
      "0016_assets.pg.sql",
      "0017_apps.sql",
      "0017_apps.pg.sql",
      "0018_exports.sql",
      "0018_exports.pg.sql",
    ]);
    expect(listMigrations("pg").map((m) => m.id)).toEqual([
      "0001_init",
      "0002_events",
      "0003_row_security",
      "0004_accounts",
      "0004_accounts",
      "0005_folders",
      "0005_folders",
      "0006_comments",
      "0006_comments",
      "0007_avatars",
      "0007_avatars",
      "0008_space_avatars",
      "0009_subscriptions",
      "0009_subscriptions",
      "0010_handoffs",
      "0010_handoffs",
      "0011_sharing",
      "0011_sharing",
      "0012_search",
      "0012_search",
      "0013_notifications",
      "0014_page_vectors",
      "0014_page_vectors",
      "0015_fk_indexes",
      "0016_assets",
      "0016_assets",
      "0017_apps",
      "0017_apps",
      "0018_exports",
      "0018_exports",
    ]);
  });

  it("finds the shipped migrations directory", () => {
    expect(MIGRATIONS_DIR.endsWith(join("server", "migrations"))).toBe(true);
  });

  it("orders the portable file before the dialect file of the same number", () => {
    const dir = mkdtempSync(join(tmpdir(), "awiki-mig-"));
    for (const f of [
      "0002_b.sqlite.sql",
      "0002_a.sql",
      "0001_x.pg.sql",
      "0001_x.sql",
      "README.md",
      "0003-bad.sql",
    ]) {
      writeFileSync(join(dir, f), "SELECT 1;");
    }
    expect(listMigrations("sqlite", dir).map((m) => m.file)).toEqual([
      "0001_x.sql",
      "0002_a.sql",
      "0002_b.sqlite.sql",
    ]);
  });
});

describe("migrate on SQLite", () => {
  it("rolls back a failing migration and records nothing for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awiki-mig-"));
    writeFileSync(join(dir, "0001_ok.sql"), "CREATE TABLE a (x INTEGER);");
    writeFileSync(
      join(dir, "0002_bad.sql"),
      "CREATE TABLE b (x INTEGER); INSERT INTO nope VALUES (1);",
    );
    const db = openSqlite(":memory:");
    await expect(migrate(db, { dir })).rejects.toThrow(/nope/);
    const tables = await sql<{
      name: string;
    }>`SELECT name FROM sqlite_master WHERE type = 'table'`.execute(db.kysely);
    const names = tables.rows.map((r) => r.name);
    expect(names).toContain("a");
    expect(names).not.toContain("b");
    const applied = await sql<{ file: string }>`SELECT file FROM awiki_migrations`.execute(
      db.kysely,
    );
    expect(applied.rows.map((r) => r.file)).toEqual(["0001_ok.sql"]);
    await db.close();
  });
});

for (const engine of ENGINES) {
  describe(`migrate on ${engine.name}`, () => {
    const t = useDb(engine);

    it("is a no-op the second time", async () => {
      expect(await migrate(t.db())).toEqual([]);
    });

    it("matches the Kysely table types column for column", async () => {
      const db = t.db();
      const actual: Record<string, string[]> = {};
      if (db.dialect === "sqlite") {
        for (const table of Object.keys(TABLES)) {
          const r = await sql<{
            name: string;
          }>`SELECT name FROM pragma_table_info(${table})`.execute(db.kysely);
          actual[table] = r.rows.map((c) => c.name);
        }
      } else {
        const r = await sql<{ table_name: string; column_name: string }>`
          SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = ${db.schema} ORDER BY ordinal_position`.execute(db.kysely);
        for (const row of r.rows) {
          actual[row.table_name] = [...(actual[row.table_name] ?? []), row.column_name];
        }
        delete actual.awiki_migrations;
      }
      const expected = Object.fromEntries(
        Object.entries(TABLES).map(([k, v]) => [k, [...v].sort()]),
      );
      const got = Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, [...v].sort()]));
      expect(got).toEqual(expected);
    });

    it.runIf(engine.name === "pg")(
      "keeps tables out of public and turns RLS on (D29)",
      async () => {
        const db = t.db();
        const r = await sql<{ relname: string; relrowsecurity: boolean }>`
        SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${db.schema} AND c.relkind = 'r'`.execute(db.kysely);
        expect(r.rows.length).toBe(Object.keys(TABLES).length + 1);
        expect(r.rows.filter((x) => !x.relrowsecurity)).toEqual([]);
      },
    );

    it.runIf(engine.name === "pg")("serialises concurrent runs", async () => {
      const results = await Promise.all([migrate(t.db()), migrate(t.db()), migrate(t.db())]);
      expect(results).toEqual([[], [], []]);
    });
  });
}
