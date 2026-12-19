/** `/pages/:id/grants` (§12.5): per-page user grants; `canManage` and the `share` scope to change. */
import { API_PREFIX, AwikiError } from "@awiki/core";
import type { Hono } from "hono";
import { requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { idempotentWrite } from "../http/idempotent.js";
import { grantJson } from "../http/page-json.js";
import { loadPage } from "../http/pages.js";
import { appendEvent } from "../store/events.js";
import { listGrants, putGrant, revokeGrant } from "../store/grants.js";
import { readCtx } from "../store/tx.js";
import { findUser } from "../store/users.js";
import { rawJson } from "./pages.js";

export function grantRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;

  app.get(`${P}/pages/:page_id/grants`, async (c) => {
    const ctx = readCtx(deps.db, deps.clock);
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id"), "manage");
    const { limit, cursor } = pageQuery<{ h: string }>(c);
    let all = await listGrants(ctx, page.id); // ordered by handle
    if (cursor) all = all.filter((g) => g.handle > cursor.h);
    const items = all.slice(0, limit);
    const last = items[items.length - 1];
    return c.json({
      items: await Promise.all(items.map((g) => grantJson(ctx, g))),
      next_cursor: all.length > limit && last ? encodeCursor({ h: last.handle }) : null,
    });
  });

  app.put(`${P}/pages/:page_id/grants/:user`, async (c) => {
    const auth = requireUser(c);
    const pageId = c.req.param("page_id");
    const userRef = c.req.param("user");
    const { raw, body } = await rawJson(c);
    if (body.scope !== "read" && body.scope !== "edit") {
      throw new AwikiError("invalid_argument", "`scope` must be read or edit.", {
        details: { field: "scope", reason: "invalid" },
      });
    }
    const scope = body.scope;
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `PUT /pages/${pageId}/grants/${userRef}`, rawBody: raw },
      async (tx) => {
        const { page } = await loadPage(tx, auth.actor, pageId, "manage", { action: "share" });
        const user = await findUser(tx, userRef);
        if (!user) {
          throw new AwikiError("not_found", `No user ${userRef}.`, {
            hint: "Grants go to existing accounts; invites come in v0.3.",
          });
        }
        const g = await putGrant(tx, {
          pageId: page.id,
          userId: user.id,
          scope,
          grantedBy: auth.user.id,
        });
        await appendEvent(tx, {
          type: "page.updated",
          pageId: page.id,
          actorId: auth.user.id,
          payload: { page: page.id, changed: ["grants"] },
        });
        return { status: 200, body: await grantJson(tx, g) };
      },
    );
  });

  app.delete(`${P}/pages/:page_id/grants/:user`, async (c) => {
    const auth = requireUser(c);
    const pageId = c.req.param("page_id");
    const userRef = c.req.param("user");
    const res = await idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `DELETE /pages/${pageId}/grants/${userRef}`, rawBody: "" },
      async (tx) => {
        const { page } = await loadPage(tx, auth.actor, pageId, "manage", { action: "share" });
        const user = await findUser(tx, userRef);
        if (user && (await revokeGrant(tx, page.id, user.id))) {
          await appendEvent(tx, {
            type: "page.updated",
            pageId: page.id,
            actorId: auth.user.id,
            payload: { page: page.id, changed: ["grants"] },
          });
        }
        return { status: 200, body: {} };
      },
    );
    // Removing a missing grant succeeds (contract: 204).
    return res.status === 200 ? c.body(null, 204) : res;
  });
}
