import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type Actor,
  canRead,
  canSeeInTrash,
  type GrantScope,
  type PageAccess,
  type PermissionTables,
  readableWhere,
  type SpaceRole,
  selectPageAccess,
  type TokenScope,
  toPageAccess,
  type UserRole,
  type Visibility,
} from "@awiki/core";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * D5: `readableWhere(actor)` must select exactly the pages for which
 * `canRead(actor, page)` holds. Random worlds (users, spaces, members, pages,
 * grants) go into a real database built from the migrations; for random
 * actors the SQL result is compared with the predicate applied row by row.
 */

const DIR = join(import.meta.dirname, "..", "migrations");
const T = 1_766_000_000_000;

function migrationSql(dialect: "sqlite" | "pg"): string[] {
  const isDialect = (f: string) => /\.(sqlite|pg)\.sql$/.test(f);
  return readdirSync(DIR)
    .filter((f) => f.endsWith(".sql") && (!isDialect(f) || f.endsWith(`.${dialect}.sql`)))
    .sort((a, b) =>
      `${a.slice(0, 4)}${isDialect(a) ? 1 : 0}${a}`.localeCompare(
        `${b.slice(0, 4)}${isDialect(b) ? 1 : 0}${b}`,
      ),
    )
    .map((f) => readFileSync(join(DIR, f), "utf8"));
}

// Deterministic PRNG so a failure is reproducible from the printed seed.
function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const chance = (p: number) => next() < p;
  return { pick, chance };
}

interface World {
  users: { id: string; role: UserRole }[];
  spaces: { id: string; ownerId: string; kind: "personal" | "team" }[];
  members: { spaceId: string; userId: string; role: SpaceRole }[];
  pages: {
    id: string;
    spaceId: string;
    ownerId: string;
    visibility: Visibility;
    linkEdit: boolean;
    deleted: boolean;
  }[];
  grants: { pageId: string; userId: string; scope: GrantScope }[];
}

const pad = (prefix: string, n: number) => `${prefix}_${String(n).padStart(12, "0")}`;

function randomWorld(seed: number): World {
  const r = rng(seed);
  const users = Array.from({ length: 5 }, (_, i) => ({
    id: pad("usr", i),
    role: r.pick(["admin", "member", "member", "visitor"] as const),
  }));
  const spaces: World["spaces"] = users.map((u, i) => ({
    id: pad("sp", i),
    ownerId: u.id,
    kind: "personal",
  }));
  for (let i = 0; i < 2; i++) {
    spaces.push({ id: pad("sp", 100 + i), ownerId: r.pick(users).id, kind: "team" });
  }
  const members: World["members"] = [];
  for (const s of spaces.filter((s) => s.kind === "team")) {
    for (const u of users) {
      if (r.chance(0.4)) {
        members.push({ spaceId: s.id, userId: u.id, role: r.pick(["viewer", "editor", "admin"]) });
      }
    }
  }
  const pages: World["pages"] = Array.from({ length: 24 }, (_, i) => ({
    id: pad("pg", i),
    spaceId: r.pick(spaces).id,
    ownerId: r.pick(users).id,
    visibility: r.pick(["private", "password", "internal", "public"] as const),
    linkEdit: r.chance(0.3),
    deleted: r.chance(0.2),
  }));
  const grants: World["grants"] = [];
  for (const p of pages) {
    for (const u of users) {
      if (r.chance(0.15))
        grants.push({ pageId: p.id, userId: u.id, scope: r.pick(["read", "edit"]) });
    }
  }
  return { users, spaces, members, pages, grants };
}

function randomActors(world: World, seed: number): Actor[] {
  const r = rng(seed ^ 0x5bd1e995);
  const scopeSets: TokenScope[][] = [["read"], ["write"], ["read", "write"], ["read", "admin"]];
  const out: Actor[] = [];
  for (let i = 0; i < 8; i++) {
    const unlocked = world.pages.filter(() => r.chance(0.2)).map((p) => p.id);
    if (i === 0) {
      out.push({ kind: "anonymous", unlocked });
      continue;
    }
    const u = r.pick(world.users);
    const token = r.chance(0.5)
      ? {
          id: "tk_000000000000",
          scopes: r.pick(scopeSets),
          // Mostly unrestricted; sometimes a real space; rarely a malformed value,
          // which must fail closed in both forms.
          spaceId: r.chance(0.3)
            ? r.pick(world.spaces).id
            : r.chance(0.1)
              ? (r.pick(["", undefined] as const) as unknown as null)
              : null,
        }
      : null;
    out.push({ kind: "user", userId: u.id, role: u.role, token, unlocked });
  }
  return out;
}

function insertStatements(w: World): [string, unknown[]][] {
  const out: [string, unknown[]][] = [];
  for (const u of w.users) {
    out.push([
      "INSERT INTO users (id, handle, display_name, role, created_at) VALUES ($1, $2, $3, $4, $5)",
      [u.id, u.id.replace("_", "-"), u.id, u.role, T],
    ]);
  }
  for (const s of w.spaces) {
    out.push([
      "INSERT INTO spaces (id, name, title, kind, owner_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [s.id, s.id.replace("_", "-"), s.id, s.kind, s.ownerId, T],
    ]);
  }
  for (const m of w.members) {
    out.push([
      "INSERT INTO space_members (space_id, user_id, role, added_by, added_at) VALUES ($1, $2, $3, $2, $4)",
      [m.spaceId, m.userId, m.role, T],
    ]);
  }
  for (const p of w.pages) {
    out.push([
      "INSERT INTO pages (id, space_id, slug, title, kind, owner_id, visibility, password_hash, link_edit, created_at, updated_at, deleted_at) VALUES ($1, $2, $1, $1, 'html', $3, $4, $5, $6, $7, $7, $8)",
      [
        p.id,
        p.spaceId,
        p.ownerId,
        p.visibility,
        p.visibility === "password" ? "scrypt$x" : null,
        p.linkEdit ? 1 : 0,
        T,
        p.deleted ? T : null,
      ],
    ]);
  }
  for (const g of w.grants) {
    out.push([
      "INSERT INTO grants (page_id, user_id, scope, granted_by, created_at) VALUES ($1, $2, $3, $2, $4)",
      [g.pageId, g.userId, g.scope, T],
    ]);
  }
  return out;
}

function accessFor(w: World, actor: Actor, p: World["pages"][number]): PageAccess {
  const uid = actor.kind === "user" ? actor.userId : null;
  return {
    id: p.id,
    spaceId: p.spaceId,
    ownerId: p.ownerId,
    visibility: p.visibility,
    linkEdit: p.linkEdit,
    deleted: p.deleted,
    // §12.3: the owner of a personal space is its admin, without a member row.
    spaceRole:
      uid !== null &&
      w.spaces.some((s) => s.id === p.spaceId && s.kind === "personal" && s.ownerId === uid)
        ? "admin"
        : (w.members.find((m) => m.spaceId === p.spaceId && m.userId === uid)?.role ?? null),
    grant: w.grants.find((g) => g.pageId === p.id && g.userId === uid)?.scope ?? null,
  };
}

/** Compile-only Kysely instances: queries run through the engine drivers directly. */
const sqliteQb = new Kysely<PermissionTables>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});
const pgQb = new Kysely<PermissionTables>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

function query(qb: Kysely<PermissionTables>, actor: Actor, includeDeleted: boolean) {
  return qb
    .selectFrom("pages")
    .select("pages.id")
    .where((eb) => readableWhere(eb, actor, { includeDeleted }))
    .orderBy("pages.id")
    .compile();
}

function loaderQuery(qb: Kysely<PermissionTables>, actor: Actor) {
  return selectPageAccess(qb, actor).orderBy("pages.id").compile();
}

type Run = (q: {
  sql: string;
  parameters: readonly unknown[];
}) => Promise<Record<string, unknown>[]>;

/**
 * For one actor: the loader's rows must match the spec's derivation of
 * PageAccess, and readableWhere must select exactly the pages the predicates
 * allow over those rows.
 */
async function check(run: Run, qb: Kysely<PermissionTables>, w: World, actor: Actor, ctx: string) {
  const loaded = (await run(loaderQuery(qb, actor))).map((r) => toPageAccess(r as never));
  expect(loaded, ctx).toEqual(
    w.pages.map((p) => accessFor(w, actor, p)).sort((a, b) => a.id.localeCompare(b.id)),
  );
  for (const includeDeleted of [false, true]) {
    const want = loaded
      .filter((p) => canRead(actor, p) || (includeDeleted && canSeeInTrash(actor, p)))
      .map((p) => p.id);
    const got = (await run(query(qb, actor, includeDeleted))).map((r) => r.id);
    expect(got, `${ctx} includeDeleted=${includeDeleted}`).toEqual(want);
  }
}

const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);

describe("loader and readableWhere match the predicates on SQLite", () => {
  it.each(SEEDS)("seed %i", async (seed) => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    for (const sql of migrationSql("sqlite")) db.exec(sql);
    const w = randomWorld(seed);
    for (const [sql, params] of insertStatements(w)) {
      db.prepare(sql.replace(/\$\d+/g, (m) => `?${m.slice(1)}`)).run(...(params as never[]));
    }
    const run: Run = async (q) =>
      db.prepare(q.sql).all(...(q.parameters as never[])) as Record<string, unknown>[];
    for (const actor of randomActors(w, seed)) {
      await check(run, sqliteQb, w, actor, JSON.stringify({ seed, actor }));
    }
    db.close();
  });
});

const PG_URL = process.env.AWIKI_TEST_PG_URL;

describe.skipIf(!PG_URL)("loader and readableWhere match the predicates on Postgres", () => {
  const client = new pg.Client({ connectionString: PG_URL });
  const base = `awiki_rw_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  beforeAll(() => client.connect());
  afterAll(() => client.end());

  it.each(SEEDS.slice(0, 15))("seed %i", async (seed) => {
    const schema = `${base}_${seed}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    try {
      await client.query(`SET search_path TO ${schema}`);
      for (const sql of migrationSql("pg")) await client.query(sql);
      const w = randomWorld(seed);
      for (const [sql, params] of insertStatements(w)) await client.query(sql, params);
      const run: Run = async (q) => (await client.query(q.sql, q.parameters as unknown[])).rows;
      for (const actor of randomActors(w, seed)) {
        await check(run, pgQb, w, actor, JSON.stringify({ seed, actor }));
      }
    } finally {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
});

describe("readableWhere in a dedicated schema (D29)", () => {
  it("qualifies every table, subqueries included", () => {
    const actor: Actor = {
      kind: "user",
      userId: "usr_000000000000",
      role: "member",
      token: null,
      unlocked: [],
    };
    const { sql } = pgQb
      .withSchema("awiki")
      .selectFrom("pages")
      .select("pages.id")
      .where((eb) => readableWhere(eb, actor))
      .compile();
    for (const table of ["pages", "space_members", "grants"]) {
      expect(sql).toContain(`"awiki"."${table}"`);
      expect(sql).not.toMatch(new RegExp(`(from|join) "${table}"`));
    }
  });
});
