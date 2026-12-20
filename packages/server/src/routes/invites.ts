/**
 * Invites (D30): admins create single-use links; anyone holding a code can
 * check it and create an account with it. Unknown, used, expired and revoked
 * codes all answer the same 404, and attempts are rate-limited per client.
 */
import { API_PREFIX, AwikiError, isId, isModerator, USER_ROLES, type UserRole } from "@awiki/core";
import type { Context, Hono } from "hono";
import { hashPassword } from "../auth/password.js";
import { appOrigin } from "../config.js";
import type { InvitesTable } from "../db/schema.js";
import { requireUser, setSessionCookie } from "../http/auth.js";
import { encodeCursor, field, jsonBody, pageQuery } from "../http/body.js";
import { clientIp } from "../http/client-ip.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { FixedWindowLimiter } from "../http/rate-limit.js";
import { meJson, userRef } from "../http/serialize.js";
import type { Ctx } from "../store/context.js";
import {
  createInvite,
  findOpenInvite,
  inviteState,
  listInvites,
  revokeInvite,
  useInvite,
} from "../store/invites.js";
import { createSession } from "../store/sessions.js";
import { readCtx, transaction } from "../store/tx.js";
import { createUser, getUser } from "../store/users.js";
import { accountPassword } from "./accounts.js";

/** Failed invite lookups per client: 20 per 15 minutes. */
export function inviteLimiter(clock?: ConstructorParameters<typeof FixedWindowLimiter>[1]) {
  return new FixedWindowLimiter({ limit: 20, windowMs: 15 * 60 * 1000 }, clock);
}

function requireAdmin(c: Context<AppEnv>) {
  const auth = requireUser(c);
  if (!isModerator(auth.actor)) {
    const viaToken = auth.actor.role === "admin";
    throw new AwikiError(
      "forbidden",
      viaToken ? "This token lacks the `admin` scope." : "Only admins can manage invites.",
      {
        hint: viaToken
          ? "Use a browser session, or a token created with the admin scope."
          : "Ask an admin of this deployment to invite people.",
        details: viaToken ? { need: "admin", reason: "scope" } : { need: "admin" },
      },
    );
  }
  return auth;
}

async function inviteJson(ctx: Ctx, row: InvitesTable) {
  const [by, used] = await Promise.all([
    getUser(ctx, row.created_by),
    row.used_by ? getUser(ctx, row.used_by) : undefined,
  ]);
  return {
    id: row.id,
    role: row.role,
    note: row.note,
    created_by: by
      ? userRef(by)
      : { id: row.created_by, handle: "unknown", display_name: "Unknown user" },
    created_at: row.created_at,
    expires_at: row.expires_at,
    used_by: used ? userRef(used) : null,
    used_at: row.used_at,
    revoked_at: row.revoked_at,
    state: inviteState(row, ctx.now()),
  };
}

const NOT_FOUND = () =>
  new AwikiError("not_found", "This invite link doesn't work.", {
    hint: "It may have been used, expired or revoked. Ask whoever sent it for a new one.",
  });

export function inviteRoutes(app: Hono<AppEnv>, deps: AppDeps, misses: FixedWindowLimiter): void {
  const P = API_PREFIX;

  app.get(`${P}/invites`, async (c) => {
    requireAdmin(c);
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const ctx = readCtx(deps.db, deps.clock);
    const rows = await listInvites(ctx, limit, cursor);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return c.json({
      items: await Promise.all(page.map((r) => inviteJson(ctx, r))),
      next_cursor:
        rows.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  app.post(`${P}/invites`, async (c) => {
    const auth = requireAdmin(c);
    const body = await jsonBody(c, { optional: true });
    const role = (field.string(body, "role", { max: 16, optional: true }) ?? "member") as UserRole;
    if (!(USER_ROLES as readonly string[]).includes(role)) {
      throw new AwikiError("invalid_argument", "`role` must be admin, member or visitor.", {
        details: { field: "role", reason: "invalid" },
      });
    }
    const days = body.expires_in_days ?? 7;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) {
      throw new AwikiError(
        "invalid_argument",
        "`expires_in_days` must be a whole number from 1 to 30.",
        {
          details: { field: "expires_in_days", reason: "invalid" },
        },
      );
    }
    const note = field.string(body, "note", { max: 200, optional: true })?.trim() || null;
    const ctx = readCtx(deps.db, deps.clock);
    const { invite, code } = await createInvite(ctx, { createdBy: auth.user.id, role, days, note });
    const url = new URL("/invite", deps.config.publicUrl);
    url.hash = code;
    return c.json({ invite: await inviteJson(ctx, invite), code, url: url.toString() }, 201);
  });

  app.delete(`${P}/invites/:invite_id`, async (c) => {
    requireAdmin(c);
    const id = c.req.param("invite_id");
    const ok = isId("invite", id) && (await revokeInvite(readCtx(deps.db, deps.clock), id));
    if (!ok) {
      throw new AwikiError("not_found", `No invite ${id}.`, { next: ["awiki invite ls --json"] });
    }
    return c.body(null, 204);
  });

  /** The invite for the body's code, counting misses against the client. */
  const lookup = async (c: Context<AppEnv>, ctx: Ctx, code: string) => {
    const key = clientIp(c, deps.config.trustProxy);
    misses.check(key);
    const invite = await findOpenInvite(ctx, code);
    if (!invite) {
      misses.hit(key);
      throw NOT_FOUND();
    }
    return invite;
  };

  app.post(`${P}/invites/check`, async (c) => {
    const body = await jsonBody(c);
    const code = field.string(body, "code", { max: 64 });
    const ctx = readCtx(deps.db, deps.clock);
    const invite = await lookup(c, ctx, code);
    const by = await getUser(ctx, invite.created_by);
    return c.json({
      role: invite.role,
      invited_by: by
        ? { handle: by.handle, display_name: by.display_name }
        : { handle: "unknown", display_name: "Unknown user" },
      expires_at: invite.expires_at,
    });
  });

  app.post(`${P}/invites/accept`, async (c) => {
    const body = await jsonBody(c);
    const code = field.string(body, "code", { max: 64 });
    const handle = field.string(body, "handle", { max: 64 }).trim().toLowerCase();
    const displayName = field.string(body, "display_name", { max: 200 }).trim();
    if (displayName === "") {
      throw new AwikiError("invalid_argument", "`display_name` can't be blank.", {
        details: { field: "display_name", reason: "blank" },
      });
    }
    const password = accountPassword(body, "password");
    await lookup(c, readCtx(deps.db, deps.clock), code);
    const passwordHash = await hashPassword(password);
    const user = await transaction(
      deps.db,
      async (tx) => {
        const invite = await findOpenInvite(tx, code);
        if (!invite) throw NOT_FOUND();
        let created: Awaited<ReturnType<typeof createUser>>;
        try {
          created = await createUser(tx, { handle, displayName, passwordHash, role: invite.role });
        } catch (err) {
          if (err instanceof AwikiError && err.code === "conflict") {
            throw new AwikiError("conflict", `The handle "${handle}" is taken.`, {
              hint: "Pick another handle.",
              next: [`awiki invite accept <url> --handle ${handle}-2 --name "${displayName}"`],
              details: { reason: "handle_taken", field: "handle" },
            });
          }
          throw err;
        }
        if (!(await useInvite(tx, invite.id, created.user.id))) throw NOT_FOUND();
        return created.user;
      },
      deps.clock,
    );
    const ctx = readCtx(deps.db, deps.clock);
    let session = null;
    // Browsers on this site get signed in straight away; the CLI signs in with `awiki login`.
    if (c.req.header("Origin") === appOrigin(deps.config)) {
      const s = await createSession(ctx, user.id, c.req.header("User-Agent") ?? null);
      setSessionCookie(c, deps.config, s.secret);
      session = s.session;
    }
    return c.json(
      await meJson(ctx, {
        actor: { kind: "user", userId: user.id, role: user.role, token: null, unlocked: [] },
        user,
        token: null,
        session,
        cookieIgnored: false,
      }),
      201,
    );
  });
}
