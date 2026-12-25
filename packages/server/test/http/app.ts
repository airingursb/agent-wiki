import type { Hono } from "hono";
import { afterAll } from "vitest";
import {
  type AppEnv,
  createApp,
  createUser,
  type Embedder,
  hashPassword,
  MemoryBlobStore,
  SearchIndexer,
  type ServerConfig,
  transaction,
  Vectors,
} from "../../src/index.js";
import { type Engine, uniq, useDb } from "../store/harness.js";

export const CONFIG: ServerConfig = {
  publicUrl: "http://localhost:7420",
  contentUrl: "http://127.0.0.1:7421",
};
export const ORIGIN = "http://localhost:7420";

/** A real app over a migrated database for one describe block. */
export function useApp(engine: Engine, config: ServerConfig = CONFIG, embedder?: Embedder) {
  const t = useDb(engine);
  let app: Hono<AppEnv> | undefined;
  let indexer: SearchIndexer | undefined;
  const blobs = new MemoryBlobStore();
  const get = () => {
    if (!app) {
      const base = { db: t.db(), blobs, config, clock: t.clock };
      const deps = embedder ? { ...base, vectors: new Vectors(base, embedder) } : base;
      indexer = new SearchIndexer(deps);
      app = createApp({ ...deps, indexer });
    }
    return app;
  };
  afterAll(() => indexer?.close());
  /** Waits until everything written so far is searchable. */
  const indexed = async () => {
    get();
    await indexer?.idle();
  };

  async function call(
    method: string,
    path: string,
    o: {
      body?: unknown;
      token?: string;
      cookie?: string;
      origin?: string | null;
      headers?: Record<string, string>;
    } = {},
  ) {
    const headers: Record<string, string> = { ...o.headers };
    if (o.body !== undefined && !(o.body instanceof Uint8Array))
      headers["Content-Type"] ??= "application/json";
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    if (o.cookie) headers.Cookie = o.cookie;
    if (o.origin !== null && o.origin !== undefined) headers.Origin = o.origin;
    const res = await get().request(path, {
      method,
      headers,
      body:
        o.body === undefined
          ? undefined
          : typeof o.body === "string" || o.body instanceof Uint8Array
            ? (o.body as BodyInit)
            : JSON.stringify(o.body),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    // biome-ignore lint/suspicious/noExplicitAny: tests assert on many response shapes
    return { status: res.status, headers: res.headers, text, json: json as any };
  }

  /** A user with a password; returns its handle and ids. */
  async function user(o: { role?: "admin" | "member" | "visitor"; password?: string } = {}) {
    const handle = uniq("u");
    const passwordHash = await hashPassword(o.password ?? "correct horse");
    const created = await transaction(t.db(), (ctx) =>
      createUser(ctx, {
        handle,
        displayName: `User ${handle}`,
        passwordHash,
        role: o.role ?? "member",
      }),
    );
    return { handle, password: o.password ?? "correct horse", ...created };
  }

  /** Signs in and returns the `Cookie` header value. */
  async function signIn(handle: string, password = "correct horse") {
    const res = await call("POST", "/api/v1/auth/login", {
      body: { handle, password },
      origin: ORIGIN,
    });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.text}`);
    return cookieFrom(res.headers);
  }

  /** A session-created API token. */
  async function token(cookie: string, body: Record<string, unknown> = { name: "t" }) {
    const res = await call("POST", "/api/v1/tokens", { body, cookie, origin: ORIGIN });
    if (res.status !== 201) throw new Error(`token create failed: ${res.status} ${res.text}`);
    return res.json as { token: { id: string; scopes: string[] }; secret: string };
  }

  return { ...t, app: get, blobs, indexed, call, user, signIn, token };
}

export function cookieFrom(headers: Headers): string {
  const set = headers.get("set-cookie") ?? "";
  const m = /awiki_session=([^;]*)/.exec(set);
  if (!m) throw new Error(`no session cookie in ${set}`);
  return `awiki_session=${m[1]}`;
}
