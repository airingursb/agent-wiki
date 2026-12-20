import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgres } from "../src/db/connect.js";
import { migrate } from "../src/db/migrate.js";

/**
 * A dedicated role that owns a pre-created schema and nothing else, the way
 * docs/deploy/supabase.md sets up a shared project: migrations must work
 * without CREATE on the database.
 */
const PG_URL = process.env.AWIKI_TEST_PG_URL;

describe.skipIf(!PG_URL)("migrating as a role that only owns its schema", () => {
  const admin = new pg.Client({ connectionString: PG_URL });
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const role = `awiki_owner_${suffix}`;
  const schema = `awiki_owned_${suffix}`;
  const password = `pw_${suffix}`;

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });

  it("has no CREATE on the database, and migrates anyway", async () => {
    const db = await admin.query("SELECT current_database() AS d");
    const can = await admin.query("SELECT has_database_privilege($1, $2, 'CREATE') AS c", [
      role,
      db.rows[0].d,
    ]);
    expect(can.rows[0].c).toBe(false);

    const u = new URL(PG_URL as string);
    u.username = role;
    u.password = password;
    const awiki = openPostgres({ url: u.toString(), schema });
    try {
      expect(await migrate(awiki)).not.toEqual([]);
      expect(await migrate(awiki)).toEqual([]);
      const owners = await admin.query(
        `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r'`,
        [schema],
      );
      expect(owners.rows).toEqual([{ owner: role }]);
    } finally {
      await awiki.close();
    }
  });
});
