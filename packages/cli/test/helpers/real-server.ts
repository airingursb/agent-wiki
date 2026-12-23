import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createUser,
  type Db,
  hashPassword,
  MemoryBlobStore,
  migrate,
  openSqlite,
  SearchIndexer,
  transaction,
} from "@awiki/server";
import { afterAll, beforeAll, expect } from "vitest";
import type { Io } from "../../src/context.js";
import { run } from "../../src/run.js";

/**
 * The real server app over in-memory SQLite, with users alice and bob, and a
 * helper that gives each test a fresh CLI home signed in as one of them.
 * Call `useRealServer()` at the top of a test file.
 */
export const SERVER = "http://localhost:7420";
export const PASSWORD = "correct horse battery";

export let db: Db;
export const clock = { t: 1_766_000_000_000, now: () => clock.t };
export let app: ReturnType<typeof createApp>;
let indexer: SearchIndexer;
/** Waits until everything written so far is searchable. */
export const indexed = () => indexer.idle();

export function useRealServer(): void {
  beforeAll(async () => {
    db = openSqlite(":memory:");
    await migrate(db);
    const blobs = new MemoryBlobStore();
    indexer = new SearchIndexer({ db, blobs, clock });
    app = createApp({
      db,
      blobs,
      indexer,
      config: { publicUrl: SERVER, contentUrl: "http://127.0.0.1:7421" },
      clock,
    });
    const passwordHash = await hashPassword(PASSWORD);
    await transaction(
      db,
      async (ctx) => {
        await createUser(ctx, { handle: "alice", displayName: "Alice", passwordHash });
        await createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash });
        await createUser(ctx, { handle: "root", displayName: "Root", passwordHash, role: "admin" });
      },
      clock,
    );
  });

  afterAll(async () => {
    await indexer.close();
    await db.close();
  });
}

export const call = (path: string, init: RequestInit = {}) => app.request(path, init);

export async function tokenFor(handle: string, scopes?: string[]): Promise<string> {
  const login = await call("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: SERVER },
    body: JSON.stringify({ handle, password: PASSWORD }),
  });
  const cookie = /awiki_session=[^;]*/.exec(login.headers.get("set-cookie") ?? "")?.[0] ?? "";
  const res = await call("/api/v1/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", origin: SERVER, cookie },
    body: JSON.stringify({ name: "cli", ...(scopes ? { scopes } : {}) }),
  });
  return ((await res.json()) as { secret: string }).secret;
}

/** A fresh CLI home signed in as `handle`, and a runner bound to it. */
export async function cli(handle: string, o: { scopes?: string[]; stdin?: () => string } = {}) {
  const home = await mkdtemp(join(tmpdir(), "awiki-read-"));
  const io: Io = {
    env: { XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") },
    cwd: home,
    home,
    hostname: "test-host",
    platform: "linux",
    fetch: (input, init) => {
      const url = new URL(input);
      return call(url.pathname + url.search, init);
    },
    sleep: async (ms) => {
      clock.t += ms;
    },
    now: () => clock.t,
    readStdin: async () => o.stdin?.() ?? "",
    log: () => {},
    openUrl: () => {},
    stdoutIsTTY: false,
  };
  const r = (...argv: string[]) => run(argv, io);
  const login = await r("login", SERVER, "--token", await tokenFor(handle, o.scopes), "--json");
  expect(login.code).toBe(0);
  return {
    home,
    io,
    r,
    j: async (...argv: string[]) => {
      const res = await r(...argv, "--json");
      if (res.code !== 0) throw new Error(`exit ${res.code}: ${res.stderr}`);
      return JSON.parse(res.stdout);
    },
    file: (name: string) => join(home, name),
  };
}
