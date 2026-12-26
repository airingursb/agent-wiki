/**
 * Event streams and page subscriptions (§15.2, D37):
 * `GET /events`, `GET /pages/:id/events`, `GET|PUT|DELETE /pages/:id/subscription`.
 *
 * A stream sends what is already past its cursor, then waits on the outbox
 * tail; every `recheckMs` it checks again that the receiver may still have
 * it (the page for a page stream, the credential for `/events`) and ends
 * with `stream.closed` when not. `Accept: application/json` answers one page
 * of the same events instead, for clients that poll.
 */
import { type Actor, API_PREFIX, AwikiError, isId, readDenial } from "@awiki/core";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { type Selected, selectMyEvents, selectPageEvents } from "../events/select.js";
import { latestSeq, type OutboxTail } from "../events/tail.js";
import { parseAfter, parseTypes } from "../events/types.js";
import { requireScope, requireUser } from "../http/auth.js";
import { pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv, Auth } from "../http/env.js";
import { loadPage } from "../http/pages.js";
import { loadPageAccess } from "../store/pages.js";
import { getSubscription, subscribe, unsubscribe } from "../store/subscriptions.js";
import { readCtx, transaction } from "../store/tx.js";

type CloseReason = "forbidden" | "not_found" | "gone";

export function eventRoutes(app: Hono<AppEnv>, deps: AppDeps, tail: OutboxTail): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);
  const opts = deps.config.events ?? {};
  const recheckMs = opts.recheckMs ?? 60_000;
  const keepAliveMs = opts.keepAliveMs ?? 25_000;

  /** Streams or pages through `select`, with `recheck` deciding whether to go on. */
  async function respond(
    c: Context<AppEnv>,
    select: (after: number, limit: number) => Promise<Selected>,
    recheck: () => Promise<CloseReason | null>,
  ) {
    const after = parseAfter(c.req.header("Last-Event-ID"), c.req.query("after"));
    const { limit } = pageQuery(c);
    if (!(c.req.header("Accept") ?? "").includes("text/event-stream")) {
      const page = await select(after ?? 0, limit);
      return c.json({ items: page.items, last_seq: page.lastSeq });
    }
    let cursor = after ?? (await latestSeq(deps.db));
    return streamSSE(c, async (stream) => {
      const abort = new AbortController();
      stream.onAbort(() => abort.abort());
      await stream.write("retry: 3000\n\n");
      let checkedAt = Date.now();
      let quietSince = Date.now();
      while (!abort.signal.aborted) {
        // Read before the events: whatever comes after it ends the wait below.
        const head = tail.head;
        const batch = await select(cursor, 200);
        for (const e of batch.items) {
          await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e) });
        }
        if (batch.items.length > 0) quietSince = Date.now();
        cursor = batch.lastSeq;
        if (batch.more) continue;
        const now = Date.now();
        const untilCheck = checkedAt + recheckMs - now;
        const untilPing = quietSince + keepAliveMs - now;
        if (untilCheck <= 0) {
          checkedAt = now;
          const reason = await recheck();
          if (reason) {
            await stream.writeSSE({ event: "stream.closed", data: JSON.stringify({ reason }) });
            break;
          }
          continue;
        }
        if (untilPing <= 0) {
          await stream.write(": keep-alive\n\n");
          quietSince = now;
          continue;
        }
        // Past `head`, not just `cursor`: newer events may all be about other pages,
        // and waiting for more than `cursor` would then end at once, forever.
        await tail.wait(Math.max(cursor, head), Math.min(untilCheck, untilPing), abort.signal);
      }
    });
  }

  app.get(`${P}/events`, async (c) => {
    const auth = requireUser(c);
    requireScope(c, "read");
    const types = parseTypes(c.req.query("types"));
    return respond(
      c,
      (after, limit) => selectMyEvents(read(), auth.actor, auth.user.id, { after, limit, types }),
      () => credentialLost(auth),
    );
  });

  app.get(`${P}/pages/:page_id/events`, async (c) => {
    const actor = c.get("auth").actor;
    const loaded = await loadPage(read(), actor, c.req.param("page_id"), "read");
    const types = parseTypes(c.req.query("types"));
    const pageId = loaded.page.id;
    return respond(
      c,
      (after, limit) => selectPageEvents(read(), actor, { pageId, after, limit, types }),
      () => pageLost(actor, pageId),
    );
  });

  /** Why a page stream must end now, or null. */
  async function pageLost(actor: Actor, pageId: string): Promise<CloseReason | null> {
    const loaded = await loadPageAccess(read(), actor, pageId);
    if (!loaded) return "not_found";
    const denial = readDenial(actor, loaded.access);
    if (!denial) return null;
    return denial.code === "gone"
      ? "gone"
      : denial.code === "forbidden"
        ? "forbidden"
        : "not_found";
  }

  /** The token was revoked or expired, the session ended, or the account was disabled. */
  async function credentialLost(auth: Auth): Promise<CloseReason | null> {
    const ctx = read();
    const now = ctx.now();
    const user = await ctx.q
      .selectFrom("users")
      .select("id")
      .where("id", "=", auth.user?.id ?? "")
      .where("disabled_at", "is", null)
      .executeTakeFirst();
    if (!user) return "forbidden";
    if (auth.token) {
      const t = await ctx.q
        .selectFrom("tokens")
        .select(["revoked_at", "expires_at"])
        .where("id", "=", auth.token.id)
        .executeTakeFirst();
      if (!t || t.revoked_at !== null || (t.expires_at !== null && t.expires_at <= now)) {
        return "forbidden";
      }
    } else if (auth.session) {
      const s = await ctx.q
        .selectFrom("sessions")
        .select("expires_at")
        .where("id", "=", auth.session.id)
        .executeTakeFirst();
      if (!s || s.expires_at <= now) return "forbidden";
    }
    return null;
  }

  // Subscriptions ----------------------------------------------------------------

  const subscriptionJson = (s: { page_id: string; created_at: number }) => ({
    page: s.page_id,
    created_at: s.created_at,
  });

  app.get(`${P}/pages/:page_id/subscription`, async (c) => {
    const auth = requireUser(c);
    const ctx = read();
    const loaded = await loadPage(ctx, auth.actor, c.req.param("page_id"), "read");
    const s = await getSubscription(ctx, auth.user.id, loaded.page.id);
    if (!s) {
      throw new AwikiError("not_found", `You don't follow ${loaded.page.id}.`, {
        next: [`awiki subscribe ${loaded.page.id}`],
      });
    }
    return c.json(subscriptionJson(s));
  });

  app.put(`${P}/pages/:page_id/subscription`, async (c) => {
    const auth = requireUser(c);
    requireScope(c, "read");
    const loaded = await loadPage(read(), auth.actor, c.req.param("page_id"), "read");
    const s = await transaction(
      deps.db,
      (tx) => subscribe(tx, auth.user.id, loaded.page.id),
      deps.clock,
    );
    return c.json(subscriptionJson(s));
  });

  app.delete(`${P}/pages/:page_id/subscription`, async (c) => {
    const auth = requireUser(c);
    requireScope(c, "read");
    const pageId = c.req.param("page_id");
    if (!isId("page", pageId)) {
      throw new AwikiError("not_found", `No page ${pageId}.`, {
        details: { field: "page_id", reason: "pattern" },
      });
    }
    // No access check: stopping is always allowed, even after access is gone.
    await transaction(deps.db, (tx) => unsubscribe(tx, auth.user.id, pageId), deps.clock);
    return c.body(null, 204);
  });
}
