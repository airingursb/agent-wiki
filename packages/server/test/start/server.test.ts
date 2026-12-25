import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { S3BlobStore } from "../../src/blobs/s3.js";
import { loadStartConfig } from "../../src/start/config.js";
import { loadPassKey, type RunningServer, shutDown, startServer } from "../../src/start/server.js";
import { fakeS3 } from "../helpers/fake-s3.js";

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

      // This hour's cleanup is scheduled and run (§4.5, §18.4).
      const end = Date.now() + 10_000;
      let job: { key: string; state: string } | undefined;
      while (Date.now() < end) {
        job = await s.db.kysely
          .selectFrom("jobs")
          .select(["key", "state"])
          .where("type", "=", "cleanup")
          .executeTakeFirst();
        if (job?.state === "done") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(job?.key).toMatch(/^cleanup:\d{4}-\d\d-\d\dT\d\d$/);
      expect(job?.state).toBe("done");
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

describe("shutDown", () => {
  it("stops the job worker while HTTP connections are still closing, and the database last", async () => {
    const events: string[] = [];
    let endConnections!: () => void;
    const connectionsEnded = new Promise<void>((r) => {
      endConnections = r;
    });
    const done = shutDown({
      // An SSE stream keeps this server closing until the client goes.
      servers: [
        async () => {
          await connectionsEnded;
          events.push("http closed");
        },
      ],
      indexer: { close: async () => void events.push("indexer closed") },
      jobs: {
        close: async (ms) => {
          events.push(`jobs closing ${ms}`);
        },
      },
      jobShutdownMs: 8000,
      db: { close: async () => void events.push("db closed") },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["jobs closing 8000"]);
    endConnections();
    await done;
    expect(events).toEqual(["jobs closing 8000", "http closed", "indexer closed", "db closed"]);
  });

  it("closes the database only after running jobs were handed back", async () => {
    const events: string[] = [];
    await shutDown({
      servers: [],
      indexer: { close: async () => {} },
      jobs: {
        close: async () => {
          await new Promise((r) => setTimeout(r, 20));
          events.push("jobs closed");
        },
      },
      jobShutdownMs: 8000,
      db: { close: async () => void events.push("db closed") },
    });
    expect(events).toEqual(["jobs closed", "db closed"]);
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

describe("startServer with S3 blobs", () => {
  /** The S3 fake behind a real HTTP server, so requests go through the real fetch. */
  async function httpS3(bucket = "awiki") {
    const fake = fakeS3({ bucket });
    const srv = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [
          k,
          Array.isArray(v) ? v.join(",") : String(v),
        ]),
      );
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await fake.fetch(`http://${req.headers.host}${req.url}`, {
        method: req.method ?? "GET",
        headers,
        ...(body ? { body } : {}),
      });
      res.writeHead(r.status);
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const { port } = srv.address() as { port: number };
    return { fake, endpoint: `http://127.0.0.1:${port}/storage/v1/s3`, close: () => srv.close() };
  }
  const creds = { AWIKI_S3_ACCESS_KEY_ID: "key", AWIKI_S3_SECRET_ACCESS_KEY: "secret" };

  it("stores blobs in the bucket and reports ready", async () => {
    const s3 = await httpS3();
    try {
      const dir = await tempDir();
      dirs.push(dir);
      const env = { ...creds, AWIKI_BLOBS: `s3://awiki/blobs?endpoint=${s3.endpoint}&region=auto` };
      const s = await start(dir, env);
      expect((await fetch(`${s.appAddress}/api/v1/ready`)).status).toBe(200);
      // No blobs directory on disk when the store is S3.
      await expect(stat(join(dir, "blobs"))).rejects.toThrow();
      const store = new S3BlobStore(
        configFor(dir, env).s3 as NonNullable<ReturnType<typeof configFor>["s3"]>,
      );
      const ref = await store.put(new TextEncoder().encode("through real fetch"));
      expect([...s3.fake.objects.keys()]).toEqual([
        `blobs/${ref.sha256.slice(0, 2)}/${ref.sha256.slice(2, 4)}/${ref.sha256}`,
      ]);
      expect(new TextDecoder().decode((await store.get(ref.sha256)) ?? new Uint8Array())).toBe(
        "through real fetch",
      );
    } finally {
      s3.close();
    }
  });

  it("answers 503 on /ready when the bucket is missing", async () => {
    const s3 = await httpS3("other");
    try {
      const dir = await tempDir();
      dirs.push(dir);
      const s = await start(dir, {
        ...creds,
        AWIKI_BLOBS: `s3://awiki?endpoint=${s3.endpoint}&region=auto`,
      });
      expect((await fetch(`${s.appAddress}/api/v1/ready`)).status).toBe(503);
    } finally {
      s3.close();
    }
  });
});

describe("startServer on one port", () => {
  /** GET with an explicit Host header (fetch can't set one). */
  function get(
    port: number,
    host: string,
    path: string,
  ): Promise<{ status: number; body: string }> {
    return new Promise((ok, fail) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
        let body = "";
        res.on("data", (d) => {
          body += String(d);
        });
        res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", fail);
      req.end();
    });
  }

  it("serves the app and the content origin by Host", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const port = await freePort();
    const config = loadStartConfig({
      flags: { data: dir, port: String(port), contentPort: String(port) },
      env: {
        AWIKI_PUBLIC_URL: "https://wiki.example.com",
        AWIKI_CONTENT_URL: "https://content.example.net",
      },
      cwd: "/",
    }).config;
    const s = await startServer(config, {});
    running.push(s);
    expect(s.appAddress).toBe(s.contentAddress);

    const ready = await get(port, "wiki.example.com", "/api/v1/ready");
    expect(ready.status).toBe(200);
    // The same path on the content host is the content app, which has no API.
    expect((await get(port, "content.example.net", "/api/v1/ready")).status).toBe(404);
    // The content host answers with the content app's own errors, never the app's.
    const viaContent = await get(port, "content.example.net", "/c/not-a-pass/index.html");
    const viaApp = await get(port, "wiki.example.com", "/c/not-a-pass/index.html");
    expect(viaApp.body).toContain("No such route");
    expect(viaContent.body).not.toContain("No such route");
  });
});
