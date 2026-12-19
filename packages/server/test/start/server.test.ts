import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadStartConfig } from "../../src/start/config.js";
import { loadPassKey, type RunningServer, startServer } from "../../src/start/server.js";

const PG_URL = process.env.AWIKI_TEST_PG_URL;

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "awiki-start-"));
}

function configFor(dataDir: string, env: Record<string, string> = {}) {
  return loadStartConfig({
    flags: { data: dataDir, port: "0", contentPort: "0", bootstrapAdmin: "alice" },
    env,
    cwd: "/",
  }).config;
}

const running: RunningServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function start(dataDir: string, env: Record<string, string> = {}) {
  const s = await startServer(configFor(dataDir, env), env);
  running.push(s);
  return s;
}

async function signIn(s: RunningServer, password: string) {
  return fetch(`${s.appAddress}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: s.config.publicUrl },
    body: JSON.stringify({ handle: "alice", password }),
  });
}

const engines = [
  { name: "sqlite", env: {} as Record<string, string> },
  ...(PG_URL
    ? [
        {
          name: "pg",
          env: {
            AWIKI_DATABASE_URL: PG_URL,
            AWIKI_DATABASE_SCHEMA: `s_${randomBytes(5).toString("hex")}`,
          },
        },
      ]
    : []),
];

for (const engine of engines) {
  describe(`awiki server on ${engine.name} (acceptance 1)`, () => {
    it("starts on an empty data dir: ready, admin can sign in, content origin serves", async () => {
      const dir = await tempDir();
      dirs.push(dir);
      const s = await start(dir, engine.env);
      expect(s.bootstrapPassword).toMatch(/^[a-z2-9]{20}$/);

      const ready = await fetch(`${s.appAddress}/api/v1/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ ok: true });

      expect((await signIn(s, "wrong-password")).status).toBe(401);
      const login = await signIn(s, s.bootstrapPassword as string);
      expect(login.status).toBe(200);
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
      const me = await fetch(`${s.appAddress}/api/v1/me`, { headers: { Cookie: cookie } });
      expect(await me.json()).toMatchObject({ user: { handle: "alice" }, role: "admin" });

      const bad = await fetch(`${s.contentAddress}/c/not-a-pass/index.html`);
      expect(bad.status).toBe(404);
      if (engine.name === "sqlite")
        expect((await stat(join(dir, "awiki.sqlite"))).isFile()).toBe(true);
    });

    it("restarts without a new admin password or pass key", async () => {
      const dir = await tempDir();
      dirs.push(dir);
      const env = { ...engine.env };
      if (env.AWIKI_DATABASE_SCHEMA)
        env.AWIKI_DATABASE_SCHEMA = `s_${randomBytes(5).toString("hex")}`;
      const first = await start(dir, env);
      const password = first.bootstrapPassword as string;
      const key = Buffer.from(first.config.passKey as Uint8Array).toString("hex");
      await first.close();
      running.splice(running.indexOf(first), 1);

      const second = await start(dir, env);
      expect(second.bootstrapPassword).toBeNull();
      expect(Buffer.from(second.config.passKey as Uint8Array).toString("hex")).toBe(key);
      expect((await signIn(second, password)).status).toBe(200);
    });
  });
}

describe("startServer failures", () => {
  it("reports a port in use and releases what it opened", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const s = await start(dir);
    const appPort = await freePort();
    const busy = String(new URL(s.contentAddress).port);
    const clash = loadStartConfig({
      flags: { data: dir, port: String(appPort), contentPort: busy },
      env: {},
      cwd: "/",
    }).config;
    // The app origin listens first; the content port is taken, so start fails…
    await expect(startServer(clash, {})).rejects.toThrow(/EADDRINUSE/);
    // …without creating an admin whose one-time password nobody saw…
    const fresh = await tempDir();
    dirs.push(fresh);
    const clashFresh = loadStartConfig({
      flags: { data: fresh, port: "0", contentPort: busy, bootstrapAdmin: "carol" },
      env: {},
      cwd: "/",
    }).config;
    await expect(startServer(clashFresh, {})).rejects.toThrow(/EADDRINUSE/);
    const retry = await startServer(
      loadStartConfig({
        flags: { data: fresh, port: "0", contentPort: "0", bootstrapAdmin: "carol" },
        env: {},
        cwd: "/",
      }).config,
      {},
    );
    running.push(retry);
    expect(retry.bootstrapPassword).toMatch(/^[a-z2-9]{20}$/);
    // …and the app port it had opened is free again.
    const again = createServer();
    await new Promise<void>((ok, fail) =>
      again.once("error", fail).listen(appPort, "127.0.0.1", ok),
    );
    await new Promise<void>((ok) => again.close(() => ok()));
    expect((await fetch(`${s.appAddress}/api/v1/ready`)).status).toBe(200);
  });

  it("answers 503 on /ready when the blob directory is gone", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const s = await start(dir);
    expect((await fetch(`${s.appAddress}/api/v1/ready`)).status).toBe(200);
    await rm(join(dir, "blobs"), { recursive: true, force: true });
    expect((await fetch(`${s.appAddress}/api/v1/ready`)).status).toBe(503);
  });

  it("answers 503 on /ready when the database is gone", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const s = await start(dir);
    await s.db.close();
    const res = await fetch(`${s.appAddress}/api/v1/ready`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unavailable");
  });
});

describe("loadPassKey", () => {
  it("creates a private key file once, then reuses it", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const a = await loadPassKey(dir, {});
    const b = await loadPassKey(dir, {});
    expect(a.length).toBe(32);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    const file = join(dir, "secrets", "pass.key");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(Buffer.from(await readFile(file)).equals(Buffer.from(a))).toBe(true);
  });

  it("prefers AWIKI_PASS_KEY in hex or base64, and rejects short keys", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const raw = randomBytes(32);
    expect(
      Buffer.from(await loadPassKey(dir, { AWIKI_PASS_KEY: raw.toString("hex") })).equals(raw),
    ).toBe(true);
    expect(
      Buffer.from(await loadPassKey(dir, { AWIKI_PASS_KEY: raw.toString("base64") })).equals(raw),
    ).toBe(true);
    await expect(loadPassKey(dir, { AWIKI_PASS_KEY: "c2hvcnQ=" })).rejects.toThrow(/32 bytes/);
    await expect(stat(join(dir, "secrets"))).rejects.toThrow();
  });
});
