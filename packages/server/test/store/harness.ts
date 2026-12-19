import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import { type Ctx, type Db, migrate, openPostgres, openSqlite, readCtx } from "../../src/index.js";

export const PG_URL = process.env.AWIKI_TEST_PG_URL;

export interface Engine {
  name: "sqlite" | "pg";
  open(): Promise<Db>;
}

/** SQLite always; Postgres when AWIKI_TEST_PG_URL is set (CI). */
export const ENGINES: Engine[] = [
  { name: "sqlite", open: async () => openSqlite(":memory:") },
  ...(PG_URL
    ? [
        {
          name: "pg" as const,
          open: async () =>
            openPostgres({ url: PG_URL, schema: `t_${randomBytes(6).toString("hex")}`, max: 4 }),
        },
      ]
    : []),
];

/** A manual clock so tests control time. */
export class TestClock {
  constructor(public t = 1_766_000_000_000) {}
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

/**
 * Opens a migrated database for a describe block and drops it afterwards.
 * Returns getters because the db exists only after beforeAll.
 */
export function useDb(engine: Engine) {
  let db: Db;
  const clock = new TestClock();
  beforeAll(async () => {
    db = await engine.open();
    await migrate(db);
  });
  afterAll(async () => {
    const schema = db.schema;
    await db.close();
    if (schema && PG_URL) {
      const c = new pg.Client({ connectionString: PG_URL });
      await c.connect();
      await c.query(`DROP SCHEMA ${schema} CASCADE`);
      await c.end();
    }
  });
  return {
    db: () => db,
    clock,
    ctx: (): Ctx => readCtx(db, clock),
  };
}

let n = 0;
/** A unique, valid handle/slug. */
export function uniq(prefix = "u"): string {
  n += 1;
  return `${prefix}${n}-${randomBytes(3).toString("hex")}`;
}
