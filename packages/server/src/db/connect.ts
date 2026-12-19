/**
 * Opens the metadata database: SQLite (better-sqlite3, §4.3) or Postgres
 * (node-postgres). Both give the same Kysely<Database>, the same integer
 * types, and the same migrations (hard rule 10).
 *
 * Postgres follows D29: tables live in their own schema (default `awiki`),
 * queries are qualified with `withSchema` so no session state is needed
 * (works through transaction-mode poolers), and int8 comes back as a number.
 */
import BetterSqlite3 from "better-sqlite3";
import { Kysely, PostgresDialect, SqliteDialect } from "kysely";
import pg from "pg";
import type { Database } from "./schema.js";

export type Dialect = "sqlite" | "pg";

export interface Db {
  dialect: Dialect;
  /** Typed queries. On Postgres, already qualified with the awiki schema. */
  kysely: Kysely<Database>;
  /** Runs a script of SQL statements without parameters (migrations only). */
  execScript(sql: string): Promise<void>;
  close(): Promise<void>;
  /** Postgres schema the tables live in; null on SQLite. */
  schema: string | null;
  /** Postgres URL for a direct (non-pooled) connection, used for migrations and LISTEN. */
  directUrl: string | null;
  /** node-postgres options for a direct connection to `directUrl` (TLS settings included). */
  directConfig?: pg.ClientConfig;
}

/** Opens a SQLite file, or `:memory:`. */
export function openSqlite(file: string): Db {
  const raw = new BetterSqlite3(file);
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");
  if (file !== ":memory:") raw.pragma("journal_mode = WAL");
  const kysely = new Kysely<Database>({ dialect: new SqliteDialect({ database: raw }) });
  return {
    dialect: "sqlite",
    kysely,
    schema: null,
    directUrl: null,
    async execScript(sql) {
      raw.exec(sql);
    },
    async close() {
      await kysely.destroy();
    },
  };
}

const INT8_OID = 20;

/**
 * node-postgres returns int8 (BIGINT) as a string; awiki's BIGINTs are ms
 * timestamps and byte sizes, far below 2^53, so return numbers like SQLite
 * does, and fail loudly if one ever isn't safe.
 */
export function pgTypeParser(oid: number, format?: "text" | "binary") {
  if (oid === INT8_OID) {
    return (value: string) => {
      const n = Number(value);
      if (!Number.isSafeInteger(n)) throw new Error(`int8 value ${value} is not a safe integer`);
      return n;
    };
  }
  return pg.types.getTypeParser(oid, format);
}

export interface PostgresOptions {
  url: string;
  /** Schema holding the awiki tables (D29). Default `awiki`. */
  schema?: string;
  /** Direct or session-mode URL for migrations; defaults to `url`. */
  directUrl?: string;
  /** Pool size. Default 10. */
  max?: number;
  /**
   * PEM of the CA that signs the server's certificate (Supabase's root CA, for
   * one). When set, TLS is required and verified against it, and any `ssl*`
   * parameters in the URLs are dropped because node-postgres lets them win.
   */
  ca?: string;
}

/** Connection options for one URL: as is, or with TLS verified against `ca`. */
export function pgConnection(url: string, ca?: string): pg.ClientConfig {
  if (!ca) return { connectionString: url };
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) {
    if (k === "ssl" || k.startsWith("ssl") || k === "uselibpqcompat") u.searchParams.delete(k);
  }
  return { connectionString: u.toString(), ssl: { ca, rejectUnauthorized: true } };
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function openPostgres(options: PostgresOptions): Db {
  const schema = options.schema ?? "awiki";
  if (!SCHEMA_NAME.test(schema)) throw new Error(`invalid Postgres schema name: ${schema}`);
  const pool = new pg.Pool({
    ...pgConnection(options.url, options.ca),
    max: options.max ?? 10,
    types: { getTypeParser: pgTypeParser },
  });
  const base = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return {
    dialect: "pg",
    kysely: base.withSchema(schema),
    schema,
    directUrl: options.directUrl ?? options.url,
    directConfig: pgConnection(options.directUrl ?? options.url, options.ca),
    async execScript(sql) {
      await pool.query(sql);
    },
    async close() {
      await base.destroy();
    },
  };
}
