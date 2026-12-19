import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openPostgres, pgConnection } from "../src/db/connect.js";
import { migrate } from "../src/db/migrate.js";

describe("pgConnection", () => {
  it("passes a URL through untouched without a CA", () => {
    expect(pgConnection("postgres://u:p@h/d?sslmode=require")).toEqual({
      connectionString: "postgres://u:p@h/d?sslmode=require",
    });
  });

  it("with a CA, verifies TLS and drops URL ssl settings that would override it", () => {
    const c = pgConnection(
      "postgres://u:p@h:6543/d?sslmode=no-verify&uselibpqcompat=true&sslrootcert=/x&application_name=awiki",
      "PEM",
    );
    expect(c).toEqual({
      connectionString: "postgres://u:p@h:6543/d?application_name=awiki",
      ssl: { ca: "PEM", rejectUnauthorized: true },
    });
  });
});

/**
 * Against a Postgres with TLS from a private CA, the way Supabase's is.
 * Set AWIKI_TEST_PG_TLS_URL (host must match the certificate) and
 * AWIKI_TEST_PG_CA (path to the CA's PEM) to run it.
 */
const TLS_URL = process.env.AWIKI_TEST_PG_TLS_URL;
const CA_FILE = process.env.AWIKI_TEST_PG_CA;

describe.skipIf(!TLS_URL || !CA_FILE)("Postgres over TLS with a private CA", () => {
  it("migrates and queries when the CA is given", async () => {
    const db = openPostgres({
      url: `${TLS_URL}?sslmode=verify-full`,
      schema: "awiki_tls_test",
      ca: readFileSync(CA_FILE as string, "utf8"),
    });
    try {
      await migrate(db);
      const n = await db.kysely
        .selectFrom("users")
        .select((eb) => eb.fn.countAll().as("n"))
        .executeTakeFirst();
      expect(Number(n?.n)).toBeGreaterThanOrEqual(0);
    } finally {
      await db.close();
    }
  });

  it("refuses the server when the CA isn't trusted", async () => {
    const db = openPostgres({ url: `${TLS_URL}?sslmode=verify-full`, schema: "awiki_tls_test" });
    try {
      await expect(migrate(db)).rejects.toThrow(/self[- ]signed|unable to verify/i);
    } finally {
      await db.close();
    }
  });
});
