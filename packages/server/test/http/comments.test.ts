import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const TEXT = {
  type: "text",
  quote: { exact: "p99 latency dropped by 18%", prefix: "Summary\n", suffix: " after" },
  position: { start: 10, end: 36 },
  heading: "Summary",
};

for (const engine of ENGINES) {
  describe(`comments on ${engine.name} (D32)`, () => {
    const a = useApp(engine);

    async function person(role: "admin" | "member" = "member") {
      const u = await a.user({ role });
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown) =>
        a.call(method, path, { cookie, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
      return { ...u, cookie, as };
    }
    type Person = Awaited<ReturnType<typeof person>>;
    async function page(owner: Person, visibility = "internal") {
      const res = await owner.as("POST", "/api/v1/pages", {
        content: "<h1>Summary</h1><p>p99 latency dropped by 18% after the cache.</p>",
        title: "Report",
        visibility,
      });
      expect(res.status, res.text).toBe(201);
      return res.json as { page: { id: string }; version: { id: string; number: number } };
    }
    const post = (p: Person, pageId: string, body: unknown) => {
      a.clock.t += 1; // threads list oldest first
      return p.as("POST", `/api/v1/pages/${pageId}/comments`, body);
    };

    it("starts threads, replies, lists them oldest first, edits and soft-deletes", async () => {
      const owner = await person();
      const reader = await person();
      const pg = await page(owner);
      const root = await post(reader, pg.page.id, {
        body: "Is this **p99**?",
        anchor: TEXT,
        version: "1",
      });
      expect(root.status, root.text).toBe(201);
      expect(root.json).toMatchObject({
        page_id: pg.page.id,
        parent_id: null,
        author: { handle: reader.handle },
        anchor: TEXT,
        anchor_version: { id: pg.version.id, number: 1 },
        state: "open",
        resolved: null,
        reactions: [],
        deleted: false,
        edited_at: null,
      });
      expect(root.json.thread_id).toBe(root.json.id);
      const pageWide = await post(owner, pg.page.id, { body: "Overall fine." });
      expect(pageWide.json.anchor).toEqual({ type: "page" });

      const reply = await post(owner, pg.page.id, { body: "Yes, p99.", parent_id: root.json.id });
      expect(reply.status).toBe(201);
      expect(reply.json).toMatchObject({ thread_id: root.json.id, parent_id: root.json.id });
      expect(reply.json.anchor).toBeUndefined();
      expect(reply.json.state).toBeUndefined();
      const nested = await post(reader, pg.page.id, { body: "Thanks", parent_id: reply.json.id });
      expect(nested.json.thread_id).toBe(root.json.id);

      const list = await reader.as("GET", `/api/v1/pages/${pg.page.id}/comments`);
      expect(list.json.items.map((t: { body: string }) => t.body)).toEqual([
        "Is this **p99**?",
        "Overall fine.",
      ]);
      expect(list.json.items[0].replies.map((r: { body: string }) => r.body)).toEqual([
        "Yes, p99.",
        "Thanks",
      ]);

      const stranger = await reader.as("PATCH", `/api/v1/comments/${reply.json.id}`, { body: "x" });
      expect(stranger.status).toBe(403);
      const edited = await reader.as("PATCH", `/api/v1/comments/${root.json.id}`, {
        body: "Is this p99 or p95?",
      });
      expect(edited.json).toMatchObject({
        body: "Is this p99 or p95?",
        edited_at: expect.any(Number),
      });

      expect((await reader.as("DELETE", `/api/v1/comments/${root.json.id}`)).status).toBe(204);
      expect((await reader.as("DELETE", `/api/v1/comments/${root.json.id}`)).status).toBe(204);
      const after = await owner.as("GET", `/api/v1/pages/${pg.page.id}/comments`);
      expect(after.json.items[0]).toMatchObject({ deleted: true, body: "", state: "open" });
      expect(after.json.items[0].replies).toHaveLength(2);
      expect(
        (await reader.as("PATCH", `/api/v1/comments/${root.json.id}`, { body: "x" })).status,
      ).toBe(404);
      // The page's owner moderates.
      expect((await owner.as("DELETE", `/api/v1/comments/${nested.json.id}`)).status).toBe(204);
    });

    it("follows canComment: sign-in, comments off, token scope, unreadable pages", async () => {
      const owner = await person();
      const reader = await person();
      const pg = await page(owner);
      const anon = await a.call("POST", `/api/v1/pages/${pg.page.id}/comments`, {
        body: { body: "hi" },
      });
      expect(anon.status).toBe(401);

      const ro = await a.token(reader.cookie, { name: "ro", scopes: ["read"] });
      const scoped = await a.call("POST", `/api/v1/pages/${pg.page.id}/comments`, {
        body: { body: "hi" },
        token: ro.secret,
      });
      expect(scoped.status).toBe(403);
      expect(scoped.json.error.details).toEqual({ need: "comment", reason: "scope" });
      const ok = await a.token(reader.cookie, { name: "c", scopes: ["read", "comment"] });
      const viaToken = await a.call("POST", `/api/v1/pages/${pg.page.id}/comments`, {
        body: { body: "from an agent" },
        token: ok.secret,
      });
      expect(viaToken.status, viaToken.text).toBe(201);

      await owner.as("PATCH", `/api/v1/pages/${pg.page.id}`, { display: { comments: "readonly" } });
      const off = await post(reader, pg.page.id, { body: "hi" });
      expect(off.status).toBe(403);
      expect(off.json.error.details).toEqual({ need: "comment", reason: "comments_off" });
      expect(
        (await reader.as("PUT", `/api/v1/comments/${viaToken.json.id}/reactions/heart`)).status,
      ).toBe(403);
      // Reading still works.
      expect(
        (await reader.as("GET", `/api/v1/pages/${pg.page.id}/comments`)).json.items,
      ).toHaveLength(1);

      const secret = await page(owner, "private");
      expect((await post(reader, secret.page.id, { body: "hi" })).status).toBe(404);
      expect((await reader.as("GET", `/api/v1/pages/${secret.page.id}/comments`)).status).toBe(404);
      const own = await post(owner, secret.page.id, { body: "note to self" });
      expect(
        (await reader.as("PUT", `/api/v1/comments/${own.json.id}/reactions/heart`)).status,
      ).toBe(404);
    });

    it("lets the thread's author or the page's editors resolve and reopen", async () => {
      const owner = await person();
      const author = await person();
      const other = await person();
      const pg = await page(owner);
      const root = await post(author, pg.page.id, { body: "Typo here", anchor: TEXT });
      const reply = await post(other, pg.page.id, { body: "+1", parent_id: root.json.id });

      expect((await other.as("POST", `/api/v1/comments/${root.json.id}/resolve`)).status).toBe(403);
      const done = await owner.as("POST", `/api/v1/comments/${reply.json.id}/resolve`, {
        note: "Fixed in v2",
      });
      expect(done.status, done.text).toBe(200);
      expect(done.json).toMatchObject({
        id: root.json.id,
        state: "resolved",
        resolved: { by: { handle: owner.handle }, note: "Fixed in v2" },
      });
      const open = await post(author, pg.page.id, { body: "Another" });
      const resolvedOnly = await owner.as(
        "GET",
        `/api/v1/pages/${pg.page.id}/comments?state=resolved`,
      );
      expect(resolvedOnly.json.items.map((t: { id: string }) => t.id)).toEqual([root.json.id]);
      const openOnly = await owner.as("GET", `/api/v1/pages/${pg.page.id}/comments?state=open`);
      expect(openOnly.json.items.map((t: { id: string }) => t.id)).toEqual([open.json.id]);

      const reopened = await author.as("POST", `/api/v1/comments/${root.json.id}/reopen`);
      expect(reopened.json).toMatchObject({ state: "open", resolved: null });
      expect((await author.as("POST", `/api/v1/comments/${root.json.id}/reopen`)).status).toBe(200);
    });

    it("counts reactions per name, once per person", async () => {
      const owner = await person();
      const other = await person();
      const pg = await page(owner);
      const c = await post(owner, pg.page.id, { body: "Ship it?" });
      const r = (p: Person, m: string, name: string) =>
        p.as(m, `/api/v1/comments/${c.json.id}/reactions/${encodeURIComponent(name)}`);
      expect((await r(owner, "PUT", "+1")).status).toBe(204);
      expect((await r(owner, "PUT", "+1")).status).toBe(204);
      await r(other, "PUT", "+1");
      await r(other, "PUT", "rocket");
      expect((await r(other, "PUT", "thumbsup")).status).toBe(404);
      const list = await owner.as("GET", `/api/v1/pages/${pg.page.id}/comments`);
      expect(list.json.items[0].reactions).toEqual([
        { name: "+1", count: 2, mine: true },
        { name: "rocket", count: 1, mine: false },
      ]);
      expect((await r(owner, "DELETE", "+1")).status).toBe(204);
      expect((await r(owner, "DELETE", "heart")).status).toBe(204);
      const after = await other.as("GET", `/api/v1/pages/${pg.page.id}/comments`);
      expect(after.json.items[0].reactions).toEqual([
        { name: "+1", count: 1, mine: true },
        { name: "rocket", count: 1, mine: true },
      ]);
    });

    it("validates bodies, anchors, replies and pages, and limits the rate", async () => {
      const owner = await person();
      const pg = await page(owner);
      const other = await page(owner);
      const bad = async (body: unknown, reason?: string) => {
        const res = await post(owner, pg.page.id, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        if (reason) expect(res.json.error.details.reason).toBe(reason);
      };
      await bad({ body: "   " });
      await bad({ body: "x".repeat(10_001) });
      await bad({ body: "x", anchor: { type: "text", quote: { exact: "" } } });
      await bad({ body: "x", anchor: { type: "page", extra: 1 } });
      await bad({ body: "x", version: 3 });
      await bad({ body: "x", extra: true }, "unknown");
      const root = await post(owner, pg.page.id, { body: "root" });
      await bad({ body: "x", parent_id: root.json.id, anchor: TEXT }, "reply");
      const wrongPage = await post(owner, other.page.id, { body: "x", parent_id: root.json.id });
      expect(wrongPage.status).toBe(404);
      const noVersion = await post(owner, pg.page.id, { body: "x", version: "9" });
      expect(noVersion.status).toBe(404);

      let last = 0;
      for (let i = 0; i < 31; i++) last = (await post(owner, pg.page.id, { body: `n${i}` })).status;
      expect(last).toBe(429);
    });
  });
}
