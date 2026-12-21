import { HANDOFF_TIMING } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

/** Handoff lifecycle, atomic claim and long-poll watch (#98, §11.5, §11.6, D21). */
const FAST = { ...CONFIG, events: { pollMs: 5, recheckMs: 60_000, keepAliveMs: 25_000 } };
const { firstClaimMs, leaseMs, pendingMs } = HANDOFF_TIMING;

for (const engine of ENGINES) {
  describe(`handoffs on ${engine.name}`, () => {
    const a = useApp(engine, FAST);

    async function person() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown) =>
        a.call(method, path, { cookie, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
      /** An API token with these scopes, and a caller using it. */
      const agent = async (scopes = ["read", "write", "comment"]) => {
        const t = await a.token(cookie, { name: "agent", scopes });
        return (method: string, path: string, body?: unknown) =>
          a.call(method, path, { token: t.secret, ...(body === undefined ? {} : { body }) });
      };
      return { ...u, id: u.user.id, cookie, as, agent };
    }

    /** A page by `owner` (published from agent session `session`) with one open thread by `by`. */
    async function pageWithThread(
      owner: Awaited<ReturnType<typeof person>>,
      o: { session?: string; by?: Awaited<ReturnType<typeof person>> } = {},
    ) {
      const pub = await owner.as("POST", "/api/v1/pages", {
        content: "<h1>Report</h1><p>p99 dropped by 18%</p>",
        title: "Report",
        visibility: "internal",
        ...(o.session
          ? { provenance: { agent: { name: "claude-code", session: o.session } } }
          : {}),
      });
      expect(pub.status, pub.text).toBe(201);
      const page = pub.json.page.id as string;
      const c = await (o.by ?? owner).as("POST", `/api/v1/pages/${page}/comments`, {
        body: "Is this p95 or p99?",
      });
      expect(c.status, c.text).toBe(201);
      return { page, thread: c.json.id as string };
    }

    it("lets page editors hand off a thread, targeting the live version's author and session", async () => {
      const owner = await person();
      const reader = await person();
      const { page, thread } = await pageWithThread(owner, { session: "sess-a", by: reader });

      const denied = await reader.as("POST", `/api/v1/comments/${thread}/handoffs`, {});
      expect(denied.status).toBe(403);
      expect(denied.json.error.details).toMatchObject({ need: "edit" });

      const noScope = await (await owner.agent(["read", "write"]))(
        "POST",
        `/api/v1/comments/${thread}/handoffs`,
      );
      expect(noScope.status).toBe(403);
      expect(noScope.json.error.details).toEqual({ need: "comment", reason: "scope" });

      // A reply id hands off its thread; tokens need comment, not write.
      const reply = await reader.as("POST", `/api/v1/pages/${page}/comments`, {
        body: "and the axis label",
        parent_id: thread,
      });
      const create = await (await owner.agent(["read", "comment"]))(
        "POST",
        `/api/v1/comments/${reply.json.id}/handoffs`,
        { note: "please check the units" },
      );
      expect(create.status, create.text).toBe(201);
      expect(create.json).toMatchObject({
        page,
        thread,
        state: "pending",
        requested_by: { id: owner.id },
        target: { user: { id: owner.id }, session: "sess-a" },
        reserved_until: a.clock.t + firstClaimMs,
        claim: null,
        note: "please check the units",
        agent_note: null,
        result_version: null,
        expires_at: a.clock.t + pendingMs,
      });
      expect(create.json.id).toMatch(/^ho_/);

      const again = await owner.as("POST", `/api/v1/comments/${thread}/handoffs`);
      expect(again.status).toBe(409);
      expect(again.json.error.details).toEqual({
        reason: "handoff_open",
        handoff: { id: create.json.id, state: "pending" },
      });

      // Threads show their latest handoff.
      const threads = await reader.as("GET", `/api/v1/pages/${page}/comments`);
      expect(threads.json.items[0].handoff).toMatchObject({ id: create.json.id, state: "pending" });

      const ev = await a
        .db()
        .kysely.selectFrom("events")
        .selectAll()
        .where("type", "=", "handoff.created")
        .execute();
      expect(ev.map((e) => JSON.parse(e.payload))).toEqual([
        { page, thread, handoff: create.json.id, state: "pending", target: owner.id },
      ]);
    });

    it("refuses resolved threads", async () => {
      const owner = await person();
      const { thread } = await pageWithThread(owner);
      await owner.as("POST", `/api/v1/comments/${thread}/resolve`);
      const r = await owner.as("POST", `/api/v1/comments/${thread}/handoffs`);
      expect(r.status).toBe(409);
      expect(r.json.error.details).toEqual({ reason: "thread_resolved" });
    });

    it("gives the publishing session the first two minutes, then any agent of the target", async () => {
      const owner = await person();
      const other = await person();
      const { thread } = await pageWithThread(owner, { session: "sess-a" });
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const agent = await owner.agent();

      const notTarget = await other.as("POST", `/api/v1/handoffs/${ho}/claim`, {});
      expect(notTarget.status).toBe(403);
      expect(notTarget.json.error.details).toEqual({ need: "handoff", reason: "not_target" });

      const early = await agent("POST", `/api/v1/handoffs/${ho}/claim`, { session: "sess-b" });
      expect(early.status).toBe(409);
      expect(early.json.error.details).toEqual({
        reason: "handoff_reserved",
        handoff: { id: ho, state: "pending" },
        until: a.clock.t + firstClaimMs,
      });
      // Watchers from other sessions skip it for now.
      expect(
        (await agent("POST", "/api/v1/handoffs/watch", { timeout: 0, session: "sess-b" })).status,
      ).toBe(204);
      expect((await agent("POST", "/api/v1/handoffs/watch", { timeout: 0 })).status).toBe(204);

      a.clock.advance(firstClaimMs);
      const later = await agent("POST", "/api/v1/handoffs/watch", {
        timeout: 0,
        session: "sess-b",
      });
      expect(later.status, later.text).toBe(200);
      expect(later.json).toMatchObject({ id: ho, state: "claimed", claim: { session: "sess-b" } });

      const twice = await agent("POST", `/api/v1/handoffs/${ho}/claim`, {});
      expect(twice.status).toBe(409);
      expect(twice.json.error.details).toEqual({
        reason: "handoff_state",
        handoff: { id: ho, state: "claimed" },
      });
    });

    it("lets the publishing session claim at once", async () => {
      const owner = await person();
      const { thread } = await pageWithThread(owner, { session: "sess-a" });
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const r = await (await owner.agent())("POST", "/api/v1/handoffs/watch", {
        timeout: 0,
        session: "sess-a",
      });
      expect(r.status, r.text).toBe(200);
      expect(r.json.id).toBe(ho);
    });

    it("holds a claim for 10 minutes, renewed by working, and only for its holder", async () => {
      const owner = await person();
      const { thread } = await pageWithThread(owner);
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const [first, second] = [await owner.agent(), await owner.agent()];
      expect((await first("POST", `/api/v1/handoffs/${ho}/claim`)).status).toBe(200);

      const elsewhere = await second("POST", `/api/v1/handoffs/${ho}/working`, {});
      expect(elsewhere.status).toBe(409);
      expect(elsewhere.json.error.details.reason).toBe("handoff_claimed_elsewhere");

      a.clock.advance(leaseMs - 1);
      const working = await first("POST", `/api/v1/handoffs/${ho}/working`, { note: "on it" });
      expect(working.status, working.text).toBe(200);
      expect(working.json).toMatchObject({
        state: "working",
        agent_note: "on it",
        claim: { until: a.clock.t + leaseMs },
      });

      a.clock.advance(leaseMs);
      const lapsed = await owner.as("GET", `/api/v1/handoffs/${ho}`);
      expect(lapsed.json).toMatchObject({ state: "pending", claim: null, agent_note: "on it" });
      const late = await first("POST", `/api/v1/handoffs/${ho}/working`, {});
      expect(late.status).toBe(409);
      expect(late.json.error.details).toEqual({
        reason: "handoff_state",
        handoff: { id: ho, state: "pending" },
      });

      // Someone else may take a lapsed claim; the first holder is then elsewhere.
      expect((await second("POST", "/api/v1/handoffs/watch", { timeout: 0 })).json.id).toBe(ho);
      const stale = await first("POST", `/api/v1/handoffs/${ho}/done`, {});
      expect(stale.json.error.details.reason).toBe("handoff_claimed_elsewhere");
    });

    it("done links the fixing version, replies and resolves the thread", async () => {
      const owner = await person();
      const reviewer = await person();
      const { page, thread } = await pageWithThread(owner, { by: reviewer });
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const agent = await owner.agent();
      await agent("POST", "/api/v1/handoffs/watch", { timeout: 0 });
      await agent("POST", `/api/v1/handoffs/${ho}/working`);
      const v1 = (await owner.as("GET", `/api/v1/pages/${page}`)).json.version.id;
      const v2 = await agent("POST", `/api/v1/pages/${page}/versions`, {
        content: "<h1>Report</h1><p>p99 dropped by 18% (p99, ms)</p>",
        base_version: v1,
      });
      expect(v2.status, v2.text).toBe(201);

      const done = await agent("POST", `/api/v1/handoffs/${ho}/done`, {
        version: "2",
        note: "Labelled the axis.",
      });
      expect(done.status, done.text).toBe(200);
      expect(done.json).toMatchObject({
        state: "done",
        claim: null,
        agent_note: "Labelled the axis.",
        result_version: { number: 2 },
      });
      const [t] = (await reviewer.as("GET", `/api/v1/pages/${page}/comments`)).json.items;
      expect(t.state).toBe("resolved");
      expect(t.resolved).toMatchObject({ by: { id: owner.id }, note: "Fixed in v2" });
      expect(t.replies.map((r: { body: string }) => r.body)).toEqual([
        "Fixed in v2.\n\nLabelled the axis.",
      ]);
      expect(t.handoff).toMatchObject({ id: ho, state: "done" });

      const again = await agent("POST", `/api/v1/handoffs/${ho}/done`, {});
      expect(again.json.error.details).toEqual({
        reason: "handoff_state",
        handoff: { id: ho, state: "done" },
      });
      // A version of another page is not a fix for this one.
      const h2 = await owner.as(
        "POST",
        `/api/v1/comments/${(await pageWithThread(owner)).thread}/handoffs`,
      );
      await agent("POST", `/api/v1/handoffs/${h2.json.id}/claim`);
      expect(
        (await agent("POST", `/api/v1/handoffs/${h2.json.id}/done`, { version: "9" })).status,
      ).toBe(404);
    });

    it("done --keep-open leaves the thread open; failed needs a note", async () => {
      const owner = await person();
      const one = await pageWithThread(owner);
      const two = await pageWithThread(owner);
      const agent = await owner.agent();
      const h1 = (await owner.as("POST", `/api/v1/comments/${one.thread}/handoffs`)).json.id;
      const h2 = (await owner.as("POST", `/api/v1/comments/${two.thread}/handoffs`)).json.id;
      await agent("POST", `/api/v1/handoffs/${h1}/claim`);
      await agent("POST", `/api/v1/handoffs/${h2}/claim`);

      const kept = await agent("POST", `/api/v1/handoffs/${h1}/done`, { keep_open: true });
      expect(kept.status, kept.text).toBe(200);
      const [t1] = (await owner.as("GET", `/api/v1/pages/${one.page}/comments`)).json.items;
      expect(t1.state).toBe("open");
      expect(t1.replies.map((r: { body: string }) => r.body)).toEqual(["Done."]);

      const noNote = await agent("POST", `/api/v1/handoffs/${h2}/failed`, {});
      expect(noNote.status).toBe(400);
      const failed = await agent("POST", `/api/v1/handoffs/${h2}/failed`, { note: "Need data" });
      expect(failed.json).toMatchObject({ state: "failed", agent_note: "Need data" });
      const [t2] = (await owner.as("GET", `/api/v1/pages/${two.page}/comments`)).json.items;
      expect(t2.state).toBe("open");
      expect(t2.replies).toEqual([]);
      // A finished handoff makes room for a new one.
      expect((await owner.as("POST", `/api/v1/comments/${two.thread}/handoffs`)).status).toBe(201);
    });

    it("expires unfinished handoffs after 7 days, computed when read", async () => {
      const owner = await person();
      const { page, thread } = await pageWithThread(owner);
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      a.clock.advance(pendingMs);
      expect((await owner.as("GET", `/api/v1/handoffs/${ho}`)).json.state).toBe("expired");
      const agent = await owner.agent();
      expect((await agent("POST", "/api/v1/handoffs/watch", { timeout: 0, page })).status).toBe(
        204,
      );
      const list = await owner.as("GET", `/api/v1/handoffs?state=expired&page=${page}`);
      expect(list.json.items.map((h: { id: string }) => h.id)).toEqual([ho]);
      expect((await owner.as("GET", `/api/v1/handoffs?page=${page}`)).json.items).toEqual([]);

      const fresh = await owner.as("POST", `/api/v1/comments/${thread}/handoffs`);
      expect(fresh.status, fresh.text).toBe(201);
      const row = await a
        .db()
        .kysely.selectFrom("handoffs")
        .select("state")
        .where("id", "=", ho)
        .executeTakeFirst();
      expect(row?.state).toBe("expired");
    });

    it("lists mine by role and state, only on pages I can still read", async () => {
      const owner = await person();
      const editor = await person();
      const { page, thread } = await pageWithThread(owner);
      await owner.as("PUT", `/api/v1/pages/${page}/grants/${editor.handle}`, { scope: "edit" });
      const ho = (await editor.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const ids = (r: { json: { items: { id: string }[] } }) => r.json.items.map((h) => h.id);

      expect(ids(await owner.as("GET", "/api/v1/handoffs"))).toEqual([ho]);
      expect(ids(await owner.as("GET", "/api/v1/handoffs?role=requested"))).toEqual([]);
      expect(ids(await editor.as("GET", "/api/v1/handoffs?role=requested"))).toEqual([ho]);
      expect(ids(await editor.as("GET", "/api/v1/handoffs"))).toEqual([]);
      expect(ids(await owner.as("GET", "/api/v1/handoffs?state=done"))).toEqual([]);
      expect((await owner.as("GET", "/api/v1/handoffs?state=nope")).status).toBe(400);

      // The page goes private: the editor's grant still reads it, a stranger does not.
      const stranger = await person();
      expect((await stranger.as("GET", `/api/v1/handoffs/${ho}`)).status).toBe(200);
      await owner.as("PATCH", `/api/v1/pages/${page}`, { visibility: "private" });
      expect((await stranger.as("GET", `/api/v1/handoffs/${ho}`)).status).toBe(404);
      await owner.as("DELETE", `/api/v1/pages/${page}/grants/${editor.handle}`);
      expect(ids(await editor.as("GET", "/api/v1/handoffs?role=requested"))).toEqual([]);
    });

    it("streams handoff events to the target and the requester", async () => {
      const owner = await person();
      const editor = await person();
      const bystander = await person();
      const { page, thread } = await pageWithThread(owner);
      await owner.as("PUT", `/api/v1/pages/${page}/grants/${editor.handle}`, { scope: "edit" });
      const after = Number(
        (
          await a
            .db()
            .kysely.selectFrom("events")
            .select((eb) => eb.fn.max("seq").as("s"))
            .executeTakeFirst()
        )?.s ?? 0,
      );
      const ho = (await editor.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      await (await owner.agent())("POST", `/api/v1/handoffs/${ho}/claim`);
      const types = async (p: Awaited<ReturnType<typeof person>>) =>
        (await p.as("GET", `/api/v1/events?after=${after}&types=handoff.*`)).json.items.map(
          (e: { type: string; data: { state: string } }) => `${e.type}:${e.data.state}`,
        );
      expect(await types(owner)).toEqual(["handoff.created:pending"]); // not my own claim
      expect(await types(editor)).toEqual(["handoff.updated:claimed"]);
      expect(await types(bystander)).toEqual([]);
    });

    it("wakes a waiting watch when a handoff arrives", async () => {
      const owner = await person();
      const { thread } = await pageWithThread(owner);
      const agent = await owner.agent();
      const started = Date.now();
      const waiting = agent("POST", "/api/v1/handoffs/watch", { timeout: 5 });
      await new Promise((r) => setTimeout(r, 100));
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const got = await waiting;
      expect(got.status, got.text).toBe(200);
      expect(got.json.id).toBe(ho);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect((await agent("POST", "/api/v1/handoffs/watch", { timeout: 26 })).status).toBe(400);
    });

    it("claims atomically: two watchers, one handoff, one winner", async () => {
      const owner = await person();
      const { thread } = await pageWithThread(owner);
      const ho = (await owner.as("POST", `/api/v1/comments/${thread}/handoffs`)).json.id;
      const [w1, w2] = [await owner.agent(), await owner.agent()];
      const got = await Promise.all([
        w1("POST", "/api/v1/handoffs/watch", { timeout: 0 }),
        w2("POST", "/api/v1/handoffs/watch", { timeout: 0 }),
      ]);
      expect(got.map((r) => r.status).sort()).toEqual([200, 204]);
      const win = got.find((r) => r.status === 200);
      expect(win?.json).toMatchObject({
        id: ho,
        state: "claimed",
        claim: { until: a.clock.t + leaseMs },
      });
    });
  });
}
