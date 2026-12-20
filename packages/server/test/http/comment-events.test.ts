import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

/** Comment, thread and reaction events in the outbox (#94, D37). */
for (const engine of ENGINES) {
  describe(`comment events on ${engine.name}`, () => {
    const a = useApp(engine);

    async function person() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown) =>
        a.call(method, path, { cookie, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
      return { ...u, id: u.user.id, as };
    }
    /** Events written after `seq`, without the outbox bookkeeping. */
    async function eventsAfter(seq: number) {
      const rows = await a
        .db()
        .kysely.selectFrom("events")
        .selectAll()
        .where("seq", ">", seq)
        .orderBy("seq")
        .execute();
      return rows.map((r) => ({
        type: r.type,
        page: r.page_id,
        actor: r.actor_id,
        payload: JSON.parse(r.payload),
      }));
    }
    const lastSeq = async () =>
      Number(
        (
          await a
            .db()
            .kysely.selectFrom("events")
            .select((eb) => eb.fn.max("seq").as("s"))
            .executeTakeFirst()
        )?.s ?? 0,
      );

    it("writes one event per change, with ids and mentions but never the body", async () => {
      const owner = await person();
      const bob = await person();
      const pub = await owner.as("POST", "/api/v1/pages", {
        content: "<h1>Plan</h1><p>Ship it.</p>",
        title: "Secret plan",
        visibility: "internal",
      });
      const page = pub.json.page.id as string;
      const start = await lastSeq();

      const root = await bob.as("POST", `/api/v1/pages/${page}/comments`, {
        body: `Looks good @${owner.handle}, and @nobody-here too`,
      });
      expect(root.status, root.text).toBe(201);
      const thread = root.json.id as string;
      const reply = await owner.as("POST", `/api/v1/pages/${page}/comments`, {
        body: `thanks @${bob.handle} (mail me at x@${bob.handle}.dev)`,
        parent_id: thread,
      });
      const replyId = reply.json.id as string;
      await owner.as("PATCH", `/api/v1/comments/${replyId}`, { body: "thanks!" });
      await bob.as("PUT", `/api/v1/comments/${replyId}/reactions/heart`);
      await bob.as("PUT", `/api/v1/comments/${replyId}/reactions/heart`); // no change
      await bob.as("DELETE", `/api/v1/comments/${replyId}/reactions/heart`);
      await bob.as("DELETE", `/api/v1/comments/${replyId}/reactions/heart`); // no change
      await bob.as("POST", `/api/v1/comments/${thread}/resolve`);
      await bob.as("POST", `/api/v1/comments/${thread}/resolve`); // already resolved
      await owner.as("POST", `/api/v1/comments/${thread}/reopen`);
      await owner.as("DELETE", `/api/v1/comments/${replyId}`);
      await owner.as("DELETE", `/api/v1/comments/${replyId}`); // already deleted

      const base = { page };
      expect(await eventsAfter(start)).toEqual([
        {
          type: "comment.created",
          page,
          actor: bob.id,
          payload: { ...base, thread, comment: thread, parent: null, mentions: [owner.id] },
        },
        {
          type: "comment.created",
          page,
          actor: owner.id,
          payload: { ...base, thread, comment: replyId, parent: thread, mentions: [bob.id] },
        },
        {
          type: "comment.edited",
          page,
          actor: owner.id,
          payload: { ...base, thread, comment: replyId, parent: thread, mentions: [] },
        },
        {
          type: "reaction.added",
          page,
          actor: bob.id,
          payload: { ...base, thread, comment: replyId, name: "heart" },
        },
        {
          type: "reaction.removed",
          page,
          actor: bob.id,
          payload: { ...base, thread, comment: replyId, name: "heart" },
        },
        { type: "thread.resolved", page, actor: bob.id, payload: { ...base, thread } },
        { type: "thread.reopened", page, actor: owner.id, payload: { ...base, thread } },
        {
          type: "comment.deleted",
          page,
          actor: owner.id,
          payload: { ...base, thread, comment: replyId, parent: thread, mentions: [] },
        },
      ]);
      // Ids and metadata only (D37): no body, no title.
      const raw = JSON.stringify(await eventsAfter(start));
      expect(raw).not.toContain("Looks good");
      expect(raw).not.toContain("Secret plan");
    });

    it("writes nothing when a write is refused", async () => {
      const owner = await person();
      const bob = await person();
      const pub = await owner.as("POST", "/api/v1/pages", {
        content: "<p>private</p>",
        title: "Mine",
        visibility: "private",
      });
      const start = await lastSeq();
      const res = await bob.as("POST", `/api/v1/pages/${pub.json.page.id}/comments`, {
        body: "hi",
      });
      expect(res.status).toBe(404);
      expect(await eventsAfter(start)).toEqual([]);
    });
  });
}
