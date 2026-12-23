/**
 * Share links and access requests (§12.5, §12.10, D38, api/openapi.yaml ›
 * sharing). Both end in ordinary grants, so `canRead` and `readableWhere`
 * don't change. Who may do what is decided by `manageDenial(…, "share")`,
 * `redeemDenial`, `canRequestAccess`, `accessLevel` and `coversScope` in core
 * (hard rule 6). A request for access answers the same way whether or not the
 * page exists or is readable; every dead share link is the same 404.
 */
import {
  type Actor,
  API_PREFIX,
  accessLevel,
  canRead,
  canRequestAccess,
  coversScope,
  isId,
  manageDenial,
  redeemDenial,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import { requireUser } from "../http/auth.js";
import { encodeCursor, pageQuery } from "../http/body.js";
import { clientIp } from "../http/client-ip.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { invalid } from "../http/handoff-args.js";
import { idempotentWrite } from "../http/idempotent.js";
import { denialError, loadPage } from "../http/pages.js";
import { FixedWindowLimiter } from "../http/rate-limit.js";
import {
  accessRequestDecided,
  accessRequestNotFound,
  alreadyHasAccess,
  deadShareLink,
  intArg,
  MAX_MESSAGE,
  MAX_NOTE,
  managedObjectError,
  objectBody,
  scopeArg,
  scopeForbidden,
  shareLinkNotFound,
  textArg,
} from "../http/sharing-args.js";
import { accessRequestsJson, pageLocator, shareLinksJson } from "../http/sharing-json.js";
import {
  ACCESS_REQUEST_STATES,
  type AccessRequestState,
  accessRequestCandidates,
  createAccessRequest,
  decideAccessRequest,
  getAccessRequest,
} from "../store/access-requests.js";
import type { Ctx } from "../store/context.js";
import { appendEvent } from "../store/events.js";
import { raiseGrant } from "../store/grants.js";
import { loadPageAccess } from "../store/pages.js";
import {
  countShareLinkUse,
  createShareLink,
  findActiveShareLink,
  getShareLink,
  listShareLinks,
  revokeShareLink,
} from "../store/share-links.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser } from "../store/users.js";

export interface SharingLimiters {
  /** Failed redemptions per client, like `/invites/check`. */
  redeem: FixedWindowLimiter;
  /** Access requests per user, counted whether or not anything is stored. */
  request: FixedWindowLimiter;
}

export function sharingLimiters(
  clock?: ConstructorParameters<typeof FixedWindowLimiter>[1],
): SharingLimiters {
  return {
    redeem: new FixedWindowLimiter({ limit: 20, windowMs: 15 * 60 * 1000 }, clock),
    request: new FixedWindowLimiter({ limit: 30, windowMs: 60 * 60 * 1000 }, clock),
  };
}

const pageUpdatedGrants = (ctx: Ctx, pageId: string, actorId: string) =>
  appendEvent(ctx, {
    type: "page.updated",
    pageId,
    actorId,
    payload: { page: pageId, changed: ["grants"] },
  });

export function sharingRoutes(app: Hono<AppEnv>, deps: AppDeps, limits: SharingLimiters): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  // Share links. ------------------------------------------------------------------

  app.get(`${P}/pages/:page_id/share-links`, async (c) => {
    const ctx = read();
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id"), "manage", {
      action: "share",
    });
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const rows = await listShareLinks(ctx, page.id, limit, cursor);
    const shown = rows.slice(0, limit);
    const last = shown[shown.length - 1];
    return c.json({
      items: await shareLinksJson(ctx, shown),
      next_cursor:
        rows.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  // No Idempotency-Key replay here: a stored response would keep the secret in the
  // database, which only ever holds its hash (as with tokens and invites).
  app.post(`${P}/pages/:page_id/share-links`, async (c) => {
    const auth = requireUser(c);
    const { body } = await objectBody(c, ["scope", "max_uses", "expires_in_days", "note"]);
    const scope = scopeArg(body, "read");
    const maxUses = intArg(body, "max_uses", { min: 1, max: 100, fallback: 1 });
    const days = intArg(body, "expires_in_days", { min: 1, max: 30, fallback: 7 });
    const note = textArg(body, "note", MAX_NOTE)?.trim() ?? null;
    const out = await transaction(
      deps.db,
      async (tx) => {
        const { page } = await loadPage(tx, auth.actor, c.req.param("page_id"), "manage", {
          action: "share",
        });
        const { link, secret } = await createShareLink(tx, {
          pageId: page.id,
          createdBy: auth.user.id,
          scope,
          maxUses,
          days,
          note,
        });
        const [json] = await shareLinksJson(tx, [link]);
        return { json, secret };
      },
      deps.clock,
    );
    const url = new URL("/share", deps.config.publicUrl);
    url.hash = out.secret;
    return c.json({ share_link: out.json, secret: out.secret, url: url.toString() }, 201);
  });

  app.delete(`${P}/share-links/:share_link_id`, async (c) => {
    const auth = requireUser(c);
    const id = c.req.param("share_link_id");
    await transaction(
      deps.db,
      async (tx) => {
        const link = isId("share_link", id) ? await getShareLink(tx, id) : undefined;
        const loaded = link ? await loadPageAccess(tx, auth.actor, link.page_id) : null;
        if (!link || !loaded) throw shareLinkNotFound(id);
        const denial = manageDenial(auth.actor, loaded.access, "share");
        if (denial) throw managedObjectError(denial, loaded.page, shareLinkNotFound(id));
        await revokeShareLink(tx, link.id);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });

  app.post(`${P}/share-links/redeem`, async (c) => {
    const auth = requireUser(c);
    const { raw, body } = await objectBody(c, ["secret"], { required: true });
    if (body.secret === undefined || body.secret === null) {
      throw invalid("secret", "`secret` is required.", "missing");
    }
    if (typeof body.secret !== "string" || body.secret.length > 256) {
      throw invalid("secret", "`secret` must be the link's secret (the part after `#`).");
    }
    const secret = body.secret;
    const client = clientIp(c, deps.config.trustProxy);
    limits.redeem.check(client);
    const dead = deadShareLink();
    try {
      return await idempotentWrite(
        c,
        deps,
        { actorId: auth.user.id, route: "POST /share-links/redeem", rawBody: raw },
        async (tx) => {
          const link = await findActiveShareLink(tx, secret);
          const loaded = link ? await loadPageAccess(tx, auth.actor, link.page_id) : null;
          if (!link || !loaded) throw dead;
          const denial = redeemDenial(auth.actor, loaded.access);
          if (denial) throw denial.code === "not_found" ? dead : denialError(denial, loaded.page);
          const page = await pageLocator(tx, loaded.page);
          if (coversScope(accessLevel(auth.actor, loaded.access), link.scope)) {
            return { status: 200, body: { page, scope: link.scope, granted: false } };
          }
          if (!(await countShareLinkUse(tx, link.id))) throw dead;
          const changed = await raiseGrant(tx, {
            pageId: link.page_id,
            userId: auth.user.id,
            scope: link.scope,
            grantedBy: link.created_by,
          });
          if (changed) await pageUpdatedGrants(tx, link.page_id, auth.user.id);
          return { status: 200, body: { page, scope: link.scope, granted: true } };
        },
      );
    } catch (err) {
      if (err === dead) limits.redeem.hit(client);
      throw err;
    }
  });

  // Access requests. --------------------------------------------------------------

  app.post(`${P}/pages/:page_id/access-requests`, async (c) => {
    const auth = requireUser(c);
    if (!canRequestAccess(auth.actor)) throw scopeForbidden("read");
    const pageId = c.req.param("page_id");
    const { raw, body } = await objectBody(c, ["scope", "message"]);
    const scope = scopeArg(body, "read");
    const message = textArg(body, "message", MAX_MESSAGE);
    limits.request.check(auth.user.id);
    limits.request.hit(auth.user.id);
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /pages/${pageId}/access-requests`, rawBody: raw },
      async (tx) => {
        const loaded = isId("page", pageId) ? await loadPageAccess(tx, auth.actor, pageId) : null;
        // Something to ask about: the page exists, isn't deleted and is in the token's
        // space. `redeemDenial` says exactly that for an actor `canRequestAccess` allows.
        if (loaded && redeemDenial(auth.actor, loaded.access) === null) {
          const level = accessLevel(auth.actor, loaded.access);
          if (!coversScope(level, scope)) {
            const row = await createAccessRequest(tx, {
              pageId,
              requesterId: auth.user.id,
              scope,
              message,
            });
            if (row) {
              await appendEvent(tx, {
                type: "access.requested",
                pageId,
                actorId: auth.user.id,
                payload: {
                  page: pageId,
                  request: row.id,
                  requester: auth.user.id,
                  scope,
                  state: "pending",
                },
              });
            }
          } else if (level !== null && canRead(auth.actor, loaded.access)) {
            // Only someone who can read the page learns anything from this answer.
            throw alreadyHasAccess(pageId, level);
          }
        }
        return { status: 202, body: { state: "pending" } };
      },
    );
  });

  app.get(`${P}/access-requests`, async (c) => {
    const auth = requireUser(c);
    const state = (c.req.query("state") ?? "pending") as AccessRequestState;
    if (!ACCESS_REQUEST_STATES.includes(state)) {
      throw invalid("state", `\`state\` must be one of ${ACCESS_REQUEST_STATES.join(", ")}.`);
    }
    const pageId = c.req.query("page");
    if (pageId !== undefined && !isId("page", pageId)) {
      throw invalid("page", "`page` must be a page id (pg_…).", "pattern");
    }
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const ctx = read();
    const manages = new Map<string, Promise<boolean>>();
    const canDecide = (id: string) => {
      let p = manages.get(id);
      if (!p) {
        p = loadPageAccess(ctx, auth.actor, id).then(
          (l) => l !== null && manageDenial(auth.actor, l.access, "share") === null,
        );
        manages.set(id, p);
      }
      return p;
    };
    // Each candidate is checked before the page is cut (hard rule 6).
    const kept: Awaited<ReturnType<typeof accessRequestCandidates>> = [];
    let before = cursor;
    const chunk = Math.min(limit + 1, 200);
    for (;;) {
      const rows = await accessRequestCandidates(ctx, auth.actor, {
        state,
        limit: chunk,
        ...(pageId ? { pageId } : {}),
        ...(before ? { before } : {}),
      });
      for (const r of rows) if (kept.length <= limit && (await canDecide(r.page_id))) kept.push(r);
      const last = rows[rows.length - 1];
      if (kept.length > limit || rows.length < chunk || !last) break;
      before = { c: last.created_at, i: last.id };
    }
    const shown = kept.slice(0, limit);
    const last = shown[shown.length - 1];
    return c.json({
      items: await accessRequestsJson(ctx, shown),
      next_cursor:
        kept.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  /** Approves or rejects a pending request (`canManage(…, "share")` on its page). */
  async function decide(c: Context<AppEnv>, decision: "approved" | "rejected") {
    const auth = requireUser(c);
    const id = c.req.param("access_request_id") ?? "";
    const { raw, body } = await objectBody(c, decision === "approved" ? ["scope"] : []);
    const asked = scopeArg(body, null);
    const verb = decision === "approved" ? "approve" : "reject";
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /access-requests/${id}/${verb}`, rawBody: raw },
      async (tx) => {
        const row = isId("access_request", id) ? await getAccessRequest(tx, id) : undefined;
        const loaded = row ? await loadPageAccess(tx, auth.actor, row.page_id) : null;
        if (!row || !loaded) throw accessRequestNotFound(id);
        const denial = manageDenial(auth.actor, loaded.access, "share");
        if (denial) throw managedObjectError(denial, loaded.page, accessRequestNotFound(id));
        if (row.state !== "pending") throw accessRequestDecided(row);
        const scope = decision === "approved" ? (asked ?? row.scope) : null;
        const done = await decideAccessRequest(tx, id, {
          state: decision,
          scope,
          by: auth.user.id,
        });
        if (!done) throw accessRequestDecided((await getAccessRequest(tx, id)) ?? row);
        if (scope && (await grantFor(tx, done.requester_id, done.page_id, scope, auth.user.id))) {
          await pageUpdatedGrants(tx, done.page_id, auth.user.id);
        }
        await appendEvent(tx, {
          type: "access.decided",
          pageId: done.page_id,
          actorId: auth.user.id,
          payload: {
            page: done.page_id,
            request: done.id,
            requester: done.requester_id,
            scope: scope ?? done.scope,
            state: decision,
          },
        });
        const [json] = await accessRequestsJson(tx, [done]);
        return { status: 200, body: json };
      },
    );
  }

  app.post(`${P}/access-requests/:access_request_id/approve`, (c) => decide(c, "approved"));
  app.post(`${P}/access-requests/:access_request_id/reject`, (c) => decide(c, "rejected"));
}

/**
 * Gives the requester `scope` on the page unless their own rights already
 * cover it (D38: no grant for access they have); never lowers a grant.
 * Returns whether a grant was created or raised.
 */
async function grantFor(
  ctx: Ctx,
  userId: string,
  pageId: string,
  scope: "read" | "edit",
  grantedBy: string,
): Promise<boolean> {
  const user = await getUser(ctx, userId);
  if (!user) return false;
  const requester: Actor = {
    kind: "user",
    userId: user.id,
    role: user.role,
    token: null,
    unlocked: [],
  };
  const loaded = await loadPageAccess(ctx, requester, pageId);
  if (!loaded || coversScope(accessLevel(requester, loaded.access), scope)) return false;
  return raiseGrant(ctx, { pageId, userId, scope, grantedBy });
}
