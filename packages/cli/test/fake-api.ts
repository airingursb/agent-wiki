import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@awiki/core";
import type { Io } from "../src/context.js";

/**
 * A stand-in for the v0.1 server, just enough of api/openapi.yaml (#4) for the
 * CLI tests: /me, /tokens, /auth/cli/*, /pages, /pages/:id, /pages/:id/versions,
 * /resolve. It lives in the CLI's tests on purpose (AGENTS.md: stubs of someone
 * else's part stay in your own package); swap it for the real app once #8/#9 land.
 */
export const TOKEN = `awiki_${"a".repeat(43)}`;
export const SERVER = "http://wiki.test";

/** Request bodies the fake reads (any route). */
interface Body {
  content: string;
  title?: string;
  slug?: string;
  space?: string;
  kind?: string;
  force?: boolean;
  base_version?: string;
  name?: string;
  scopes?: string[];
  provenance?: unknown;
}

interface StoredVersion {
  id: string;
  number: number;
  sha256: string;
  title: string;
  kind: string;
  forced: boolean;
  base: { id: string; number: number } | null;
  provenance: unknown;
}

export class FakeApi {
  tokens = new Map<
    string,
    { id: string; name: string; scopes: string[]; revoked_at: number | null }
  >();
  pages = new Map<string, { id: string; slug: string; space: string; versions: StoredVersion[] }>();
  requests: Array<{ method: string; path: string; headers: Headers; body: Body | undefined }> = [];
  /** Fail the next N requests with this status before answering. */
  failNext: { count: number; status: number } = { count: 0, status: 503 };
  cliLogin: "pending" | "approved" | "denied" = "pending";
  pollsUntilApproved = 1;
  private idempotency = new Map<string, Response>();

  constructor() {
    this.tokens.set(TOKEN, {
      id: "tk_0000000000aa",
      name: "laptop",
      scopes: ["read", "write", "comment", "share", "tokens"],
      revoked_at: null,
    });
  }

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Body) : undefined;
    this.requests.push({ method, path: url.pathname + url.search, headers, body });
    if (this.failNext.count > 0) {
      this.failNext.count--;
      return json({ error: err("unavailable", "busy", true) }, this.failNext.status);
    }
    const key = headers.get("idempotency-key");
    if (key && this.idempotency.has(key)) {
      const prev = this.idempotency.get(key) as Response;
      const replay = new Response(await prev.clone().text(), {
        status: prev.status,
        headers: prev.headers,
      });
      replay.headers.set("idempotent-replayed", "true");
      return replay;
    }
    const res = this.route(method, url, headers, body ?? { content: "" });
    if (key) this.idempotency.set(key, res.clone());
    return res;
  };

  private actor(headers: Headers) {
    const auth = headers.get("authorization");
    const token = auth?.startsWith("Bearer ") ? this.tokens.get(auth.slice(7)) : undefined;
    return token && !token.revoked_at ? token : null;
  }

  private route(method: string, url: URL, headers: Headers, body: Body): Response {
    const p = url.pathname.replace(/^\/api\/v1/, "");
    const actor = this.actor(headers);
    if (method === "POST" && p === "/auth/cli/start") {
      return json(
        {
          code: "KQ7M-4TRD",
          verify_url: `${SERVER}/cli/KQ7M-4TRD`,
          poll_token: "poll-secret",
          interval_ms: 1000,
          expires_at: Date.now() + 600_000,
        },
        201,
      );
    }
    if (method === "POST" && p === "/auth/cli/poll") {
      if (this.cliLogin === "denied") return json({ state: "denied" });
      if (--this.pollsUntilApproved > 0) return json({ state: "pending" });
      return json({ state: "approved", token: TOKEN });
    }
    if (method === "GET" && p === "/me") {
      if (!actor) return json({ kind: "anonymous" });
      return json({
        kind: "user",
        user: { id: "usr_0000000000aa", handle: "siyao" },
        role: "member",
        via: "token",
        scopes: actor.scopes,
        token: tokenView(actor),
        personal_space: { id: "sp_0000000000aa", name: "siyao" },
      });
    }
    if (!actor) return json({ error: err("unauthenticated", "Sign in first.") }, 401);
    if (method === "GET" && p === "/tokens") {
      return json({ items: [...this.tokens.values()].map(tokenView), next_cursor: null });
    }
    if (method === "POST" && p === "/tokens") {
      const secret = `awiki_${"b".repeat(42)}${this.tokens.size}`;
      const t = {
        id: newId("token"),
        name: body.name ?? "unnamed",
        scopes: body.scopes ?? ["read", "write", "comment", "share"],
        revoked_at: null,
      };
      this.tokens.set(secret, t);
      return json({ token: tokenView(t), secret }, 201);
    }
    const revoke = /^\/tokens\/(tk_\w+)$/.exec(p);
    if (method === "DELETE" && revoke) {
      for (const t of this.tokens.values()) if (t.id === revoke[1]) t.revoked_at = Date.now();
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && p === "/resolve") {
      const m = /^awiki:\/\/([^/]+)\/(.+)$/.exec(url.searchParams.get("ref") ?? "");
      const page = [...this.pages.values()].find((pg) => pg.space === m?.[1] && pg.slug === m?.[2]);
      if (!page) return json({ error: err("not_found", "No such page.") }, 404);
      return json({ page: this.pageView(page), version: ref(last(page)), via_alias: false });
    }
    if (method === "POST" && p === "/pages") {
      const id = newId("page");
      const page = {
        id,
        slug: body.slug ?? (body.title ?? "page").toLowerCase().replace(/\W+/g, "-"),
        space: body.space ?? "siyao",
        versions: [] as StoredVersion[],
      };
      this.pages.set(id, page);
      const v = this.addVersion(page, body, null);
      return json({ page: this.pageView(page), version: v, unchanged: false }, 201);
    }
    const pageMatch = /^\/pages\/(pg_\w+)(\/versions)?$/.exec(p);
    const page = pageMatch ? this.pages.get(pageMatch[1] as string) : undefined;
    if (pageMatch && !page) return json({ error: err("not_found", "No such page.") }, 404);
    if (page && method === "GET" && !pageMatch?.[2]) {
      const n = Number(url.searchParams.get("version"));
      const v = page.versions.find((x) => x.number === n) ?? last(page);
      return json({ page: this.pageView(page), version: v });
    }
    if (page && method === "POST" && pageMatch?.[2]) {
      const live = last(page);
      const sha = sha256(body.content);
      if (sha === live.sha256 && (body.title === undefined || body.title === live.title)) {
        return json({ page: this.pageView(page), version: live, unchanged: true });
      }
      if (!body.force && body.base_version !== live.id) {
        return json(
          {
            error: {
              ...err("conflict", "The page changed since your base version."),
              details: { reason: "stale_base", live: ref(live) },
            },
          },
          409,
        );
      }
      const v = this.addVersion(page, body, ref(live));
      return json({ page: this.pageView(page), version: v, unchanged: false }, 201);
    }
    return json({ error: err("not_found", `No route ${method} ${p}`) }, 404);
  }

  /** Someone else publishes a new version (for conflict tests). */
  publishAsOther(pageId: string, content: string): void {
    const page = this.pages.get(pageId);
    if (!page) throw new Error("no page");
    this.addVersion(page, { content }, ref(last(page)));
  }

  private addVersion(
    page: { versions: StoredVersion[] },
    body: Body,
    base: StoredVersion["base"],
  ): StoredVersion {
    const v: StoredVersion = {
      id: newId("version"),
      number: page.versions.length + 1,
      sha256: sha256(body.content),
      title: body.title ?? "Untitled",
      kind: body.kind ?? "html",
      forced: Boolean(body.force),
      base,
      provenance: body.provenance,
    };
    page.versions.push(v);
    return v;
  }

  private pageView(page: { id: string; slug: string; space: string; versions: StoredVersion[] }) {
    return {
      id: page.id,
      space: { id: "sp_0000000000aa", name: page.space },
      slug: page.slug,
      address: `awiki://${page.space}/${page.slug}`,
      url: `${SERVER}/p/${page.id}`,
      title: last(page).title,
      kind: last(page).kind,
      visibility: "private",
      live: ref(last(page)),
    };
  }
}

function last(page: { versions: StoredVersion[] }): StoredVersion {
  return page.versions[page.versions.length - 1] as StoredVersion;
}
function ref(v: StoredVersion) {
  return { id: v.id, number: v.number };
}
function tokenView(t: { id: string; name: string; scopes: string[]; revoked_at: number | null }) {
  return {
    id: t.id,
    name: t.name,
    scopes: t.scopes,
    space: null,
    created_at: 0,
    expires_at: null,
    last_used_at: null,
    revoked_at: t.revoked_at,
  };
}
function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function err(code: string, message: string, retryable = false) {
  return { code, message, hint: null, next: [], request_id: "req_0000000000aa", retryable };
}
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req_0000000000aa" },
  });
}

/** A fresh home, config and state directory, plus I/O wired to `api`. */
export async function testIo(
  api: FakeApi,
  overrides: Partial<Io> = {},
): Promise<Io & { logs: string[]; opened: string[] }> {
  const home = await mkdtemp(join(tmpdir(), "awiki-cli-"));
  const logs: string[] = [];
  const opened: string[] = [];
  let clock = 1_766_140_000_000;
  return {
    env: { XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") },
    cwd: home,
    home,
    hostname: "test-host",
    platform: "linux",
    fetch: api.fetch,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    readStdin: async () => "",
    log: (line) => logs.push(line),
    openUrl: (url) => opened.push(url),
    stdoutIsTTY: false,
    logs,
    opened,
    ...overrides,
  };
}
