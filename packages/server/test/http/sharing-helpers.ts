import { expect } from "vitest";
import type { Engine } from "../store/harness.js";
import { uniq } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

/** Each person gets their own client address, so per-client limits don't cross tests. */
export const SHARING_CONFIG = {
  ...CONFIG,
  trustProxy: 1,
  events: { pollMs: 5, recheckMs: 60_000, keepAliveMs: 25_000 },
};

let ip = 0;

/** The app plus people, pages and polling helpers for the sharing tests (D38). */
export function useSharing(engine: Engine) {
  const a = useApp(engine, SHARING_CONFIG);

  async function person(role: "admin" | "member" | "visitor" = "member") {
    const u = await a.user({ role });
    const cookie = await a.signIn(u.handle);
    ip += 1;
    const addr = `198.51.${Math.floor(ip / 250)}.${ip % 250}`;
    const as = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
      a.call(method, path, {
        cookie,
        origin: ORIGIN,
        headers: { "X-Forwarded-For": addr, ...headers },
        ...(body === undefined ? {} : { body }),
      });
    /** A caller through an API token with these scopes (and optional space). */
    const agent = async (scopes: string[], space?: string) => {
      const t = await a.token(cookie, { name: "agent", scopes, ...(space ? { space } : {}) });
      return (method: string, path: string, body?: unknown) =>
        a.call(method, path, {
          token: t.secret,
          headers: { "X-Forwarded-For": addr },
          ...(body === undefined ? {} : { body }),
        });
    };
    return { ...u, id: u.user.id, cookie, as, agent };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  async function page(owner: Person, visibility = "private", space?: string) {
    const res = await owner.as("POST", "/api/v1/pages", {
      content: "<h1>Plan</h1><p>Ship it.</p>",
      title: "Secret plan",
      visibility,
      ...(space ? { space } : {}),
    });
    expect(res.status, res.text).toBe(201);
    return res.json.page.id as string;
  }

  /** A team space `owner` administers, with `others` added in their roles. */
  async function team(owner: Person, others: [Person, "viewer" | "editor" | "admin"][] = []) {
    const name = uniq("t");
    const res = await owner.as("POST", "/api/v1/spaces", { name });
    expect(res.status, res.text).toBe(201);
    for (const [p, role] of others) {
      const add = await owner.as("PUT", `/api/v1/spaces/${name}/members/${p.handle}`, { role });
      expect(add.status, add.text).toBe(200);
    }
    return name;
  }

  async function deletePage(owner: Person, pageId: string) {
    const res = await owner.as("DELETE", `/api/v1/pages/${pageId}`);
    expect(res.status, res.text).toBeLessThan(300);
  }

  /** One JSON page of an event stream. */
  async function poll(p: Person, path: string) {
    const res = await p.as("GET", path, undefined, { Accept: "application/json" });
    expect(res.status, res.text).toBe(200);
    return res.json as {
      items: { type: string; page: string; actor: string; data: Record<string, unknown> }[];
      last_seq: number;
    };
  }

  /** The newest outbox seq, to read only what a test writes after it. */
  async function head() {
    const r = await a
      .db()
      .kysely.selectFrom("events")
      .select((eb) => eb.fn.max("seq").as("s"))
      .executeTakeFirst();
    return Number(r?.s ?? 0);
  }

  /** An error body without its request id, to compare answers. */
  const errorOf = (res: { json: { error: Record<string, unknown> } }) => {
    const { request_id: _id, ...rest } = res.json.error;
    return rest;
  };

  return { a, person, page, team, deletePage, poll, head, errorOf };
}

export type Sharing = ReturnType<typeof useSharing>;
export type SharingPerson = Awaited<ReturnType<Sharing["person"]>>;
