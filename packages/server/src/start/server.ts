/**
 * `awiki server` (§18.1): open the database, migrate, create the bootstrap
 * admin, then serve the app and content origins. The CLI imports this lazily;
 * `src/main.ts` runs it directly for `pnpm dev`.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { hashPassword } from "../auth/password.js";
import { DiskBlobStore } from "../blobs/disk.js";
import { S3BlobStore } from "../blobs/s3.js";
import { Chromium, findChromium } from "../browser/index.js";
import { checkOrigins, type ServerConfig } from "../config.js";
import { createContentApp } from "../content/app.js";
import { type Db, openPostgres, openSqlite } from "../db/connect.js";
import { migrate } from "../db/migrate.js";
import { createApp } from "../index.js";
import { CleanupScheduler, JobWorker, jobHandlers } from "../jobs/index.js";
import { Embedder } from "../search/embedder.js";
import { SearchIndexer } from "../search/indexer.js";
import { Vectors } from "../search/vectors.js";
import { transaction } from "../store/tx.js";
import { createUser, getUserByHandle } from "../store/users.js";
import type { StartConfig } from "./config.js";

export interface RunningServer {
  /** Where the app and content origins actually listen (useful with port 0). */
  appAddress: string;
  contentAddress: string;
  config: ServerConfig;
  db: Db;
  /** The bootstrap admin's one-time password, when this start created them. */
  bootstrapPassword: string | null;
  warnings: string[];
  close(): Promise<void>;
}

/** 32 bytes from `AWIKI_PASS_KEY` (base64 or hex), else `<data>/secrets/pass.key`, created on first start. */
export async function loadPassKey(
  dataDir: string,
  env: Record<string, string | undefined>,
): Promise<Uint8Array> {
  const fromEnv = env.AWIKI_PASS_KEY;
  if (fromEnv) {
    const key = /^[0-9a-f]{64,}$/i.test(fromEnv)
      ? Buffer.from(fromEnv, "hex")
      : Buffer.from(fromEnv, "base64");
    if (key.length < 32)
      throw new Error("AWIKI_PASS_KEY must hold at least 32 bytes (base64 or hex).");
    return key;
  }
  const dir = join(dataDir, "secrets");
  const file = join(dir, "pass.key");
  try {
    const key = await readFile(file);
    if (key.length < 32)
      throw new Error(`${file} is shorter than 32 bytes; delete it to make a new one.`);
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  // `wx`: never overwrite a key another process wrote first.
  await writeFile(file, key, { mode: 0o600, flag: "wx" }).catch(async (err) => {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  });
  await chmod(file, 0o600);
  return readFile(file);
}

/** A readable random password: 20 characters from a 32-letter alphabet (100 bits). */
function oneTimePassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(20);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** Creates the admin on first start; on later starts an existing handle is left alone. */
export async function bootstrapAdmin(db: Db, handle: string): Promise<string | null> {
  return transaction(db, async (ctx) => {
    if (await getUserByHandle(ctx, handle)) return null;
    const password = oneTimePassword();
    await createUser(ctx, {
      handle,
      displayName: handle,
      role: "admin",
      passwordHash: await hashPassword(password),
    });
    return password;
  });
}

function listen(
  fetch: (req: Request, env?: unknown) => Response | Promise<Response>,
  port: number,
  host: string,
): Promise<ServerType> {
  return new Promise((resolveListen, reject) => {
    const server = serve({ fetch, port, hostname: host }, () => resolveListen(server));
    server.once("error", reject);
  });
}

function addressOf(server: ServerType): string {
  const a = server.address() as AddressInfo;
  const host = a.family === "IPv6" ? `[${a.address}]` : a.address;
  return `http://${host}:${a.port}`;
}

export interface ShutdownParts {
  /** Stop listening and wait for open connections (SSE included) to end. */
  servers: Array<() => Promise<void>>;
  indexer: { close(): Promise<void> };
  jobs: { close(timeoutMs: number): Promise<void> };
  jobShutdownMs: number;
  db: { close(): Promise<void> };
}

/**
 * Stops everything, the database last. The job worker stops claiming at once,
 * alongside the HTTP servers rather than after them: open connections (SSE)
 * can keep a server closing for a long time, and the worker would go on
 * taking jobs it then has to hand back. Within `jobShutdownMs` running jobs
 * finish or go back to the queue.
 */
export async function shutDown(p: ShutdownParts): Promise<void> {
  await Promise.all([
    p.jobs.close(p.jobShutdownMs),
    (async () => {
      await Promise.all(p.servers.map((close) => close()));
      await p.indexer.close();
    })(),
  ]);
  await p.db.close();
}

const isLoopback = (url: string) =>
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(url).hostname);

export async function startServer(
  start: StartConfig,
  env: Record<string, string | undefined> = process.env,
): Promise<RunningServer> {
  await mkdir(start.dataDir, { recursive: true });
  if (!start.s3) await mkdir(start.blobsDir, { recursive: true });
  const db = start.databaseUrl
    ? openPostgres({
        url: start.databaseUrl,
        schema: start.databaseSchema,
        ...(start.databaseDirectUrl ? { directUrl: start.databaseDirectUrl } : {}),
        ...(start.databaseCa ? { ca: start.databaseCa } : {}),
      })
    : openSqlite(join(start.dataDir, "awiki.sqlite"));
  const opened: ServerType[] = [];
  try {
    await migrate(db);
    const config: ServerConfig = {
      publicUrl: start.publicUrl,
      contentUrl: start.contentUrl,
      passKey: await loadPassKey(start.dataDir, env),
      contentExternal: start.contentExternal,
      trustProxy: start.trustProxy,
    };
    const warnings = checkOrigins(config);
    const blobs = start.s3 ? new S3BlobStore(start.s3) : new DiskBlobStore(start.blobsDir);
    const vectors = start.embeddings
      ? { vectors: new Vectors({ db }, new Embedder(start.embeddings)) }
      : {};
    if (start.embeddings && !isLoopback(start.embeddings.url)) {
      warnings.push(
        `Semantic search is on: the text of every page, private ones included, and every search go to ${new URL(start.embeddings.url).origin} (docs/deploy/semantic-search.md).`,
      );
    }
    const indexer = new SearchIndexer({ db, blobs, ...vectors }, (m) => console.error(m));
    const log = (m: string) => console.error(m);
    const chromium = await findChromium(start.chromium, env).then(
      (path) => (path ? new Chromium({ path, sandbox: start.chromiumSandbox }) : null),
      (err: Error) => {
        warnings.push(`${err.message} PDFs, covers and the text of apps are off.`);
        return null;
      },
    );
    const browser = chromium ? { chromium } : {};
    const jobs = new JobWorker({
      db,
      handlers: jobHandlers({ db, blobs, config, log, indexer, ...browser }),
      log,
    });
    const cleanup = new CleanupScheduler({ db, log, onScheduled: () => jobs.wake() });
    const deps = { db, blobs, config, indexer, ...vectors, ...browser };
    const appFetch = createApp(deps).fetch;
    const contentFetch = createContentApp(deps).fetch;
    let app: ServerType;
    let content: ServerType;
    if (start.port !== 0 && start.port === start.contentPort) {
      // One port (container hosts): route by Host. The config loader made sure
      // the two URLs have different host names.
      const contentHost = new URL(start.contentUrl).hostname;
      app = await listen(
        (req, env) =>
          (new URL(req.url).hostname === contentHost ? contentFetch : appFetch)(req, env),
        start.port,
        start.host,
      );
      opened.push(app);
      content = app;
    } else {
      app = await listen(appFetch, start.port, start.host);
      opened.push(app);
      content = await listen(contentFetch, start.contentPort, start.host);
      opened.push(content);
    }
    // Only once both origins listen: a failed start must not create the admin
    // and lose the one-time password it never printed.
    const bootstrapPassword = start.bootstrapAdmin
      ? await bootstrapAdmin(db, start.bootstrapAdmin)
      : null;
    indexer.start();
    jobs.start();
    cleanup.start();
    return {
      appAddress: addressOf(app),
      contentAddress: addressOf(content),
      config,
      db,
      bootstrapPassword,
      warnings,
      close: () => {
        cleanup.stop();
        return shutDown({
          servers: opened.map((s) => () => new Promise<void>((r) => s.close(() => r()))),
          indexer,
          jobs: {
            // The browser goes once no job uses it.
            close: async (ms) => {
              await jobs.close(ms);
              await chromium?.close();
            },
          },
          jobShutdownMs: start.jobShutdownMs,
          db,
        });
      },
    };
  } catch (err) {
    await Promise.all(opened.map((s) => new Promise<void>((r) => s.close(() => r()))));
    await db.close();
    throw err;
  }
}
