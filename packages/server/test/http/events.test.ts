import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

/** Event streams and subscriptions (#95, #96, D37). */
const FAST = { ...CONFIG, events: { pollMs: 5, recheckMs: 60, keepAliveMs: 40 } };

for (const engine of ENGINES) {
  describe(`events on ${engine.name}`, () => {
    const a = useApp(engine, FAST);

    async function person() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
        a.call(method, path, {
          cookie,
          origin: ORIGIN,
          ...(body === undefined ? {} : { body }),
          ...(headers ? { headers } : {}),
        });
      return { ...u, id: u.user.id, cookie, as };
    }
    type Person = Awaited<ReturnType<typeof person>>;

    async function page(owner: Person, visibility = "internal") {
      const res = await owner.as("POST", "/api/v1/pages", {
        content: "<h1>Plan</h1><p>Ship it.</p>",
        title: "Secret plan",
        visibility,
      });
      expect(res.status, res.text).toBe(201);
      return res.json.page.id as string;
    }
    const comment = async (p: Person, pageId: string, body: string, parent?: string) => {
      const res = await p.as("POST", `/api/v1/pages/${pageId}/comments`, {
        body,
        ...(parent ? { parent_id: parent } : {}),
      });
      expect(res.status, res.text).toBe(201);
      return res.json.id as string;
    };
    /** One JSON page of `path`. */
    const poll = async (p: Person, path: string) => {
      const res = await p.as("GET", path, undefined, { Accept: "application/json" });
      expect(res.status, res.text).toBe(200);
      return res.json as { items: { type: string; page: string; seq: number }[]; last_seq: number };
    };
    const types = (r: { items: { type: string }[] }) => r.items.map((e) => e.type);
    /** The newest outbox seq, to read only what a test writes after it. */
    const head = async () =>
      Number(
        (
          await a
            .db()
            .kysely.selectFrom("events")
            .select((eb) => eb.fn.max("seq").as("s"))
            .executeTakeFirst()
        )?.s ?? 0,
      );

    it("my events: my pages, followed pages, my threads and mentions, never my own", async () => {
      const alice = await person();
      const bob = await person();
      const carol = await person();
      const start = await head();
      const mine = await page(alice);
      const bobs = await page(bob);
      const other = await page(carol);

      // On alice's page: bob comments (relevant), alice replies (her own: left out).
      const t1 = await comment(bob, mine, "hello");
      await comment(alice, mine, "hi", t1);
      // On bob's page: alice starts a thread; carol replies there (relevant), and
      // carol comments elsewhere on it (not relevant to alice).
      const t2 = await comment(alice, bobs, "question");
      await comment(carol, bobs, "answer", t2);
      await comment(carol, bobs, "unrelated");
      // On carol's page: a mention of alice is relevant, other comments are not.
      await comment(carol, other, "nothing here");
      await comment(carol, other, `@${alice.handle} look`);

      const got = await poll(alice, `/api/v1/events?after=${start}`);
      expect(got.items.map((e) => [e.type, e.page])).toEqual([
        ["comment.created", mine],
        ["comment.created", bobs],
        ["comment.created", other],
      ]);
      // A follow adds the rest of carol's page.
      expect((await alice.as("PUT", `/api/v1/pages/${other}/subscription`)).status).toBe(200);
      await comment(carol, other, "now you see it");
      const next = await poll(alice, `/api/v1/events?after=${got.last_seq}`);
      expect(types(next)).toEqual(["comment.created"]);
      expect(next.items[0]?.page).toBe(other);
      // Polling again from the end gives nothing and keeps the cursor.
      const again = await poll(alice, `/api/v1/events?after=${next.last_seq}`);
      expect(again).toEqual({ items: [], last_seq: next.last_seq });
    });

    it("delivers only what the receiver can read now, and never titles or bodies", async () => {
      const alice = await person();
      const bob = await person();
      const pg = await page(alice, "internal");
      await bob.as("PUT", `/api/v1/pages/${pg}/subscription`);
      const start = await head();
      await comment(alice, pg, "visible");
      // The page goes private: later events, and the earlier one, are no longer delivered.
      expect(
        (await alice.as("PATCH", `/api/v1/pages/${pg}`, { visibility: "private" })).status,
      ).toBe(200);
      await comment(alice, pg, "hidden");
      expect((await poll(bob, `/api/v1/events?after=${start}`)).items).toEqual([]);
      // Its page stream is gone for bob too.
      expect(
        (
          await bob.as("GET", `/api/v1/pages/${pg}/events`, undefined, {
            Accept: "application/json",
          })
        ).status,
      ).toBe(404);
      // Alice's own stream shows everything about the page, without titles or bodies.
      const all = await poll(alice, `/api/v1/pages/${pg}/events?after=0`);
      expect(types(all)).toEqual([
        "page.created",
        "comment.created",
        "page.updated",
        "comment.created",
      ]);
      const raw = JSON.stringify(all);
      expect(raw).not.toContain("Secret plan");
      expect(raw).not.toContain("visible");
      expect(all.items[0]).toMatchObject({
        id: expect.stringMatching(/^ev_/),
        type: "page.created",
        page: pg,
        actor: alice.id,
        data: { page: pg, version: { number: 1 } },
      });
    });

    it("deleted pages: managers still get page.deleted, nobody gets a page stream", async () => {
      const alice = await person();
      const bob = await person();
      const pg = await page(alice);
      await bob.as("PUT", `/api/v1/pages/${pg}/subscription`);
      const start = await head();
      // Root deletes it; alice manages it, bob only read it.
      const root = await a.user({ role: "admin" });
      const rootCookie = await a.signIn(root.handle);
      await a.call("DELETE", `/api/v1/pages/${pg}`, { cookie: rootCookie, origin: ORIGIN });
      expect(types(await poll(alice, `/api/v1/events?after=${start}`))).toEqual(["page.deleted"]);
      expect((await poll(bob, `/api/v1/events?after=${start}`)).items).toEqual([]);
      const stream = await alice.as("GET", `/api/v1/pages/${pg}/events`, undefined, {
        Accept: "application/json",
      });
      expect(stream.status).toBe(410);
    });

    it("filters by type and validates the cursor and types", async () => {
      const alice = await person();
      const pg = await page(alice);
      const t = await comment(alice, pg, "one");
      await alice.as("POST", `/api/v1/comments/${t}/resolve`);
      const only = await poll(
        alice,
        `/api/v1/pages/${pg}/events?after=0&types=thread.*,page.created`,
      );
      expect(types(only)).toEqual(["page.created", "thread.resolved"]);
      const limited = await poll(alice, `/api/v1/pages/${pg}/events?after=0&limit=2`);
      expect(types(limited)).toEqual(["page.created", "comment.created"]);
      expect(
        types(await poll(alice, `/api/v1/pages/${pg}/events?after=${limited.last_seq}`)),
      ).toEqual(["thread.resolved"]);
      for (const q of ["types=comment.nope", "types=bogus.*", "after=-1", "after=x"]) {
        const res = await alice.as("GET", `/api/v1/pages/${pg}/events?${q}`, undefined, {
          Accept: "application/json",
        });
        expect(res.status, q).toBe(400);
        expect(res.json.error.code).toBe("invalid_argument");
      }
      const anon = await a.call("GET", "/api/v1/events", {
        headers: { Accept: "application/json" },
      });
      expect(anon.status).toBe(401);
    });

    it("subscriptions: follow, read back, follow again, stop", async () => {
      const alice = await person();
      const bob = await person();
      const pg = await page(alice);
      expect((await bob.as("GET", `/api/v1/pages/${pg}/subscription`)).status).toBe(404);
      a.clock.t += 10;
      const first = await bob.as("PUT", `/api/v1/pages/${pg}/subscription`);
      expect(first.json).toEqual({ page: pg, created_at: a.clock.t });
      a.clock.t += 10;
      const second = await bob.as("PUT", `/api/v1/pages/${pg}/subscription`);
      expect(second.json.created_at).toBe(first.json.created_at);
      expect((await bob.as("GET", `/api/v1/pages/${pg}/subscription`)).json).toEqual(first.json);
      expect((await bob.as("DELETE", `/api/v1/pages/${pg}/subscription`)).status).toBe(204);
      expect((await bob.as("DELETE", `/api/v1/pages/${pg}/subscription`)).status).toBe(204);
      expect((await bob.as("GET", `/api/v1/pages/${pg}/subscription`)).status).toBe(404);
      // Can't follow what you can't read; a read-only token may follow.
      const secret = await page(alice, "private");
      expect((await bob.as("PUT", `/api/v1/pages/${secret}/subscription`)).status).toBe(404);
      const tok = await a.token(bob.cookie, { name: "ro", scopes: ["read"] });
      const viaToken = await a.call("PUT", `/api/v1/pages/${pg}/subscription`, {
        token: tok.secret,
      });
      expect(viaToken.status).toBe(200);
    });

    it("streams SSE: resumes from Last-Event-ID, keeps alive, closes when access goes", async () => {
      const alice = await person();
      const bob = await person();
      const pg = await page(alice);
      const t = await comment(alice, pg, "first");
      const all = await poll(alice, `/api/v1/pages/${pg}/events?after=0`);
      const firstSeq = all.items[0]?.seq ?? 0;

      const res = await a.app().request(`/api/v1/pages/${pg}/events`, {
        headers: {
          Accept: "text/event-stream",
          Cookie: bob.cookie,
          "Last-Event-ID": String(firstSeq),
        },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      const until = async (re: RegExp) => {
        const deadline = Date.now() + 3000;
        while (!re.test(text)) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${re}:\n${text}`);
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        return text;
      };
      // The missed comment arrives first, then a live one.
      await until(/event: comment\.created/);
      expect(text).toContain("retry: 3000");
      expect(text).not.toContain("event: page.created");
      await comment(alice, pg, "second", t);
      await until(/event: comment\.created[\s\S]*event: comment\.created/);
      const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
      expect(ids).toEqual([...ids].sort((x, y) => x - y));
      expect(ids[0]).toBeGreaterThan(firstSeq);
      await until(/: keep-alive/);
      // Alice makes the page private: bob's stream ends at the next re-check.
      await alice.as("PATCH", `/api/v1/pages/${pg}`, { visibility: "private" });
      await until(/event: stream\.closed\ndata: \{"reason":"not_found"\}/);
      const { done } = await reader.read();
      expect(done).toBe(true);
    });

    it("a page's stream waits quietly while other pages change, and still gets its own", async () => {
      const alice = await person();
      const pg = await page(alice);
      const other = await page(alice);
      const res = await a.app().request(`/api/v1/pages/${pg}/events`, {
        headers: { Accept: "text/event-stream", Cookie: alice.cookie },
      });
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      const read = async () => {
        const { value, done } = await reader.read();
        text += decoder.decode(value, { stream: true });
        return !done;
      };
      // Reads all the time, like a browser: a stream nobody reads waits anyway.
      const reading = (async () => {
        while (!text.includes("comment.created") && (await read()));
      })();
      // Newer than anything this stream will send: it used to ask again without
      // a pause, which on SQLite left the server no time for anything else.
      await comment(alice, other, "elsewhere");
      let turns = 0;
      const end = Date.now() + 200;
      while (Date.now() < end) {
        await new Promise((r) => setTimeout(r, 10));
        turns++;
      }
      expect(turns).toBeGreaterThan(5);
      await comment(alice, pg, "here");
      await reading;
      expect(text).toContain(`"page":"${pg}"`);
      expect(text).not.toContain(other);
      await reader.cancel();
    });

    it("/events closes its stream when the token is revoked", async () => {
      const alice = await person();
      const tok = await a.token(alice.cookie, { name: "watch", scopes: ["read"] });
      const res = await a.app().request("/api/v1/events", {
        headers: { Accept: "text/event-stream", Authorization: `Bearer ${tok.secret}` },
      });
      expect(res.status).toBe(200);
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      await alice.as("DELETE", `/api/v1/tokens/${tok.token.id}`);
      const deadline = Date.now() + 3000;
      while (!text.includes("stream.closed") && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain('event: stream.closed\ndata: {"reason":"forbidden"}');
    });
  });
}
