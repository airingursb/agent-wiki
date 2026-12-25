import { randomBytes } from "node:crypto";
import { newId } from "@awiki/core";
import type { AccessRequest, GrantScope, PersonRef, ShareLink } from "../src/api-types.js";
import { FakeApi, SERVER, TOKEN } from "./fake-api.js";

/**
 * A stand-in for the D38 sharing routes (#121), written from api/openapi.yaml
 * ("sharing (D38)": `ShareLink`, `AccessRequest` and the 8 routes) while the
 * server half is built on another branch. Everything else goes to `FakeApi`.
 * It stays in the CLI's tests on purpose (AGENTS.md: stubs of someone else's
 * part stay in your own package): once the server routes land, the tests that
 * use it move to the real app (`helpers/real-server.ts`) and this file goes.
 *
 * One signed-in user (`@siyao`, the `FakeApi` token). `level` is that user's
 * access to each page; a page with no entry they can manage if it exists.
 */
export type Level = "none" | "read" | "edit" | "manage";

const ME: PersonRef = { id: "usr_0000000000aa", handle: "siyao", display_name: "Siyao" };
const DAY = 24 * 60 * 60 * 1000;
const RANK: Record<Level, number> = { none: 0, read: 1, edit: 2, manage: 3 };

interface Req {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

export class FakeSharingApi {
  readonly base = new FakeApi();
  /** Every request this fake answered itself (the base keeps its own list). */
  requests: Req[] = [];
  level = new Map<string, Level>();
  links = new Map<string, { link: ShareLink; secret: string }>();
  accessRequests: AccessRequest[] = [];
  now = 1_766_140_000_000;

  /** A page in the base fake, as if published; returns its id. */
  addPage(slug: string, space = "siyao"): string {
    const id = newId("page");
    this.base.pages.set(id, {
      id,
      slug,
      space,
      versions: [
        {
          id: newId("version"),
          number: 1,
          sha256: "0".repeat(64),
          title: slug,
          kind: "md",
          forced: false,
          base: null,
          provenance: null,
        },
      ],
    });
    return id;
  }

  /** A request someone else made on one of the pages (for `access pending`/`decide`). */
  addRequest(
    page: string,
    requester: PersonRef,
    message: string | null,
    scope: GrantScope = "read",
  ) {
    const r: AccessRequest = {
      id: newId("access_request"),
      page: { id: page, address: this.address(page) },
      requester,
      scope,
      message,
      state: "pending",
      decided_scope: null,
      decided_by: null,
      decided_at: null,
      created_at: this.now,
    };
    this.accessRequests.unshift(r);
    return r;
  }

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const p = url.pathname.replace(/^\/api\/v1/, "");
    if (
      !/^\/(share-links|access-requests)\b|^\/pages\/[^/]+\/(share-links|access-requests)$/.test(p)
    ) {
      return this.base.fetch(input, init);
    }
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method: init.method ?? "GET", url, headers, body });
    const auth = headers.get("authorization");
    const token = auth?.startsWith("Bearer ") ? this.base.tokens.get(auth.slice(7)) : undefined;
    if (!token || token.revoked_at) return error(401, "unauthenticated", "Sign in first.");
    return this.route(init.method ?? "GET", p, url, body);
  };

  private address(page: string): string {
    const pg = this.base.pages.get(page);
    return pg ? `awiki://${pg.space}/${pg.slug}` : "";
  }

  private levelOf(page: string): Level {
    if (!this.base.pages.has(page)) return "none";
    return this.level.get(page) ?? "manage";
  }

  /** 404 unless the caller can manage the page; 403 when they can read it but not manage it. */
  private manageDenied(page: string): Response | null {
    const level = this.levelOf(page);
    if (level === "manage") return null;
    if (level === "none") return error(404, "not_found", "No such page.");
    return error(403, "forbidden", "You can't manage this page.", { need: "manage" });
  }

  private route(method: string, p: string, url: URL, body: Record<string, unknown> | undefined) {
    const pageLinks = /^\/pages\/(pg_\w+)\/share-links$/.exec(p);
    if (pageLinks && method === "GET") {
      const page = pageLinks[1] as string;
      const denied = this.manageDenied(page);
      if (denied) return denied;
      const items = [...this.links.values()].map((l) => l.link).filter((l) => l.page_id === page);
      return json(paginate(items.reverse(), url));
    }
    if (pageLinks && method === "POST") {
      const page = pageLinks[1] as string;
      const bad = check(body ?? {}, {
        scope: (v) => v === "read" || v === "edit",
        max_uses: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100,
        expires_in_days: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 30,
        note: (v) => typeof v === "string" && v.length <= 200,
      });
      if (bad) return bad;
      const denied = this.manageDenied(page);
      if (denied) return denied;
      const b = body ?? {};
      const secret = randomBytes(32).toString("base64url");
      const link: ShareLink = {
        id: newId("share_link"),
        page_id: page,
        scope: (b.scope as GrantScope) ?? "read",
        max_uses: (b.max_uses as number) ?? 1,
        uses: 0,
        note: (b.note as string) ?? null,
        created_by: ME,
        created_at: this.now,
        expires_at: this.now + ((b.expires_in_days as number) ?? 7) * DAY,
        last_used_at: null,
        revoked_at: null,
        state: "active",
      };
      this.links.set(link.id, { link, secret });
      return json({ share_link: link, secret, url: `${url.origin}/share#${secret}` }, 201);
    }
    const revoke = /^\/share-links\/(sl_\w+)$/.exec(p);
    if (revoke && method === "DELETE") {
      const entry = this.links.get(revoke[1] as string);
      if (!entry || this.levelOf(entry.link.page_id) !== "manage") {
        return error(404, "not_found", "No such share link.");
      }
      entry.link.revoked_at ??= this.now;
      entry.link.state = "revoked";
      return new Response(null, { status: 204, headers: { "x-request-id": "req_0000000000aa" } });
    }
    if (p === "/share-links/redeem" && method === "POST") {
      const bad = check(body ?? {}, {
        secret: (v) => typeof v === "string" && /^[\w-]{43}$/.test(v),
      });
      if (bad) return bad;
      if (typeof body?.secret !== "string")
        return error(400, "invalid_argument", "secret is required.");
      const entry = [...this.links.values()].find((l) => l.secret === body.secret);
      if (!entry) return error(404, "not_found", "That link doesn't work.");
      const link = entry.link;
      if (link.state !== "active" || !this.base.pages.has(link.page_id)) {
        return error(404, "not_found", "That link doesn't work.");
      }
      const page = { id: link.page_id, address: this.address(link.page_id) };
      if (RANK[this.levelOf(link.page_id)] >= RANK[link.scope]) {
        return json({ page, scope: link.scope, granted: false });
      }
      this.level.set(link.page_id, link.scope);
      link.uses++;
      link.last_used_at = this.now;
      if (link.uses >= link.max_uses) link.state = "used_up";
      return json({ page, scope: link.scope, granted: true });
    }
    const ask = /^\/pages\/(pg_\w+)\/access-requests$/.exec(p);
    if (ask && method === "POST") {
      const page = ask[1] as string;
      const bad = check(body ?? {}, {
        scope: (v) => v === "read" || v === "edit",
        message: (v) => typeof v === "string" && v.length <= 500,
      });
      if (bad) return bad;
      const scope = (body?.scope as GrantScope) ?? "read";
      const level = this.levelOf(page);
      if (level !== "none" && RANK[level] >= RANK[scope]) {
        return error(
          409,
          "conflict",
          "You already have that access.",
          { reason: "already_has_access", level },
          [`awiki open ${page}`],
        );
      }
      const exists = this.base.pages.has(page);
      const open = this.accessRequests.find(
        (r) => r.page.id === page && r.requester.id === ME.id && r.state === "pending",
      );
      if (exists && !open) this.addRequest(page, ME, (body?.message as string) ?? null, scope);
      return json({ state: "pending" }, 202);
    }
    if (p === "/access-requests" && method === "GET") {
      const state = url.searchParams.get("state") ?? "pending";
      const page = url.searchParams.get("page");
      const items = this.accessRequests.filter(
        (r) =>
          r.state === state &&
          (!page || r.page.id === page) &&
          this.levelOf(r.page.id) === "manage",
      );
      return json(paginate(items, url));
    }
    const decide = /^\/access-requests\/(ar_\w+)\/(approve|reject)$/.exec(p);
    if (decide && method === "POST") {
      const approve = decide[2] === "approve";
      if (!approve && body !== undefined)
        return error(400, "invalid_argument", "reject takes no body.");
      const bad = check(body ?? {}, { scope: (v) => v === "read" || v === "edit" });
      if (bad) return bad;
      const r = this.accessRequests.find((x) => x.id === decide[1]);
      if (!r || this.levelOf(r.page.id) !== "manage")
        return error(404, "not_found", "No such request.");
      if (r.state !== "pending") {
        return error(
          409,
          "conflict",
          "That request is already decided.",
          {
            reason: "access_request_decided",
            request: { id: r.id, state: r.state },
          },
          ["awiki access pending"],
        );
      }
      r.state = approve ? "approved" : "rejected";
      r.decided_scope = approve ? ((body?.scope as GrantScope) ?? r.scope) : null;
      r.decided_by = ME;
      r.decided_at = this.now;
      return json(r);
    }
    return error(404, "not_found", `No route ${method} ${p}`);
  }
}

/** `additionalProperties: false` plus a check per field, as the contract's request bodies say. */
function check(body: Record<string, unknown>, fields: Record<string, (v: unknown) => boolean>) {
  for (const [k, v] of Object.entries(body)) {
    const ok = fields[k];
    if (!ok)
      return error(400, "invalid_argument", `Unknown field ${k}.`, { field: k, reason: "unknown" });
    if (!ok(v)) return error(400, "invalid_argument", `Bad ${k}.`, { field: k, reason: "invalid" });
  }
  return null;
}

function paginate<T>(items: T[], url: URL) {
  const limit = Number(url.searchParams.get("limit") ?? 50);
  const start = Number(url.searchParams.get("cursor") ?? 0);
  const next = start + limit < items.length ? String(start + limit) : null;
  return { items: items.slice(start, start + limit), next_cursor: next };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req_0000000000aa" },
  });
}

function error(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  next: string[] = [],
): Response {
  return json(
    {
      error: {
        code,
        message,
        hint: null,
        next,
        ...(details ? { details } : {}),
        request_id: "req_0000000000aa",
        retryable: false,
      },
    },
    status,
  );
}

export { SERVER, TOKEN };
