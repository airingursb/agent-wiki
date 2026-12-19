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
  transaction,
} from "@awiki/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/context.js";
import { run } from "../src/run.js";

/**
 * The same commands as commands.test.ts, against the real server app (#32,
 * #33) over an in-memory SQLite database. Publishing still uses the fake API
 * until the page routes (#8) land.
 */
const SERVER = "http://localhost:7420";
const PASSWORD = "correct horse battery";

let db: Db;
const clock = { t: 1_766_000_000_000, now: () => clock.t };
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = openSqlite(":memory:");
  await migrate(db);
  app = createApp({
    db,
    blobs: new MemoryBlobStore(),
    config: { publicUrl: SERVER, contentUrl: "http://127.0.0.1:7421" },
    clock,
  });
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(
    db,
    (ctx) => createUser(ctx, { handle: "siyao", displayName: "Siyao", passwordHash }),
    clock,
  );
});

afterAll(async () => {
  await db.close();
});

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app.request(path, init);
}

/** Signs in through the browser login route and returns the session cookie. */
async function browserSession(): Promise<string> {
  const res = await call("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: SERVER },
    body: JSON.stringify({ handle: "siyao", password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const m = /awiki_session=([^;]*)/.exec(res.headers.get("set-cookie") ?? "");
  if (!m) throw new Error("no session cookie");
  return `awiki_session=${m[1]}`;
}

async function sessionToken(cookie: string): Promise<string> {
  const res = await call("/api/v1/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", origin: SERVER, cookie },
    body: JSON.stringify({
      name: "laptop",
      scopes: ["read", "write", "comment", "share", "tokens"],
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

async function io(overrides: Partial<Io> = {}): Promise<Io & { logs: string[] }> {
  const home = await mkdtemp(join(tmpdir(), "awiki-real-"));
  const logs: string[] = [];
  return {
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
    readStdin: async () => "",
    log: (line) => logs.push(line),
    openUrl: () => {},
    stdoutIsTTY: false,
    logs,
    ...overrides,
  };
}

const json = (r: { stdout: string }) => JSON.parse(r.stdout);

describe("CLI against the real server", () => {
  it("login --token, whoami, token create/list/revoke, logout --revoke", async () => {
    const token = await sessionToken(await browserSession());
    const env = await io();

    const login = await run(["login", SERVER, "--token", token, "--json"], env);
    expect(login.code, login.stderr).toBe(0);
    expect(json(login)).toMatchObject({ server: SERVER, user: { handle: "siyao" } });

    const who = await run(["whoami", "--json"], env);
    expect(who.code, who.stderr).toBe(0);
    expect(json(who)).toMatchObject({ via: "token", personal_space: { name: "siyao" } });

    const created = await run(
      ["token", "create", "--name", "ci", "--scopes", "read,write", "--json"],
      env,
    );
    expect(created.code, created.stderr).toBe(0);
    const ci = json(created);
    expect(ci.secret).toMatch(/^awiki_[A-Za-z0-9_-]{43}$/);
    expect(ci.token.scopes).toEqual(["read", "write"]);

    const list = await run(["token", "list", "--json"], env);
    expect(json(list).items.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining(["ci", "laptop"]),
    );

    expect((await run(["token", "revoke", ci.token.id, "--json"], env)).code).toBe(0);

    const out = await run(["logout", "--revoke", "--json"], env);
    expect(json(out)).toEqual({ server: SERVER, signed_out: true, revoked: true });
    expect((await run(["whoami", "--json"], env)).code).toBe(3);
    // The revoked token is refused by the server, not just forgotten locally.
    const reused = await run(["login", SERVER, "--token", token, "--json"], await io());
    expect(reused.code).toBe(3);
  });

  it("browser login: approve in the browser, the CLI receives a token once", async () => {
    const cookie = await browserSession();
    let approved = false;
    const env = await io({
      sleep: async (ms) => {
        clock.t += ms;
        if (approved) return;
        const code = /code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(env.logs.join("\n"))?.[1];
        if (!code) throw new Error("the CLI did not print the code");
        const form = new URLSearchParams({ code, decision: "approve", expires: "30d", space: "" });
        for (const s of ["read", "write"]) form.append("scopes", s);
        const res = await call("/login/cli", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: SERVER, cookie },
          body: form.toString(),
        });
        expect(res.status).toBe(200);
        approved = true;
      },
    });
    const r = await run(["login", SERVER, "--scopes", "read,write", "--json"], env);
    expect(r.code, r.stderr).toBe(0);
    expect(json(r)).toMatchObject({ user: { handle: "siyao" }, scopes: ["read", "write"] });
    expect((await run(["whoami", "--json"], env)).code).toBe(0);
  });

  it("browser login: a denial exits 4", async () => {
    const cookie = await browserSession();
    let denied = false;
    const env = await io({
      sleep: async (ms) => {
        clock.t += ms;
        if (denied) return;
        const code = /code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(env.logs.join("\n"))?.[1] ?? "";
        const res = await call("/login/cli", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: SERVER, cookie },
          body: new URLSearchParams({ code, decision: "deny" }).toString(),
        });
        expect(res.status).toBe(200);
        denied = true;
      },
    });
    const r = await run(["login", SERVER, "--json"], env);
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stderr).error.code).toBe("forbidden");
  });
});
