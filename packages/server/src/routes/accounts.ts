/**
 * The signed-in user's own account (D30, D33): display name, password,
 * profile picture and signed-in browsers. Invites are in `invites.ts`.
 */
import { API_PREFIX, AwikiError, isId } from "@awiki/core";
import type { Hono } from "hono";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { clearSessionCookie, requireScope, requireUser } from "../http/auth.js";
import { encodeCursor, field, jsonBody, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { MAX_AVATAR_BYTES, sniffImage } from "../http/image.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { meJson } from "../http/serialize.js";
import { recordBlob } from "../store/blobs.js";
import { deleteOtherSessions, deleteUserSession, listSessions } from "../store/sessions.js";
import { readCtx, transaction } from "../store/tx.js";
import { findUser, getUser, setAvatar, setDisplayName, setPasswordHash } from "../store/users.js";

/** Account passwords (D30); page passwords keep their own rule. */
export const MIN_ACCOUNT_PASSWORD = 12;

export function accountPassword(body: Record<string, unknown>, name: string): string {
  const pw = field.string(body, name, { max: 1024 });
  if (pw.length < MIN_ACCOUNT_PASSWORD) {
    throw new AwikiError(
      "invalid_argument",
      `The password must be at least ${MIN_ACCOUNT_PASSWORD} characters.`,
      {
        hint: "A few random words make a long password that is easy to type.",
        details: { field: name, reason: "too_short" },
      },
    );
  }
  return pw;
}

/** `failures` is the app-wide sign-in limiter: wrong current passwords count toward it. */
export function accountRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  failures: FixedWindowLimiter,
): void {
  const P = API_PREFIX;
  const me = async (c: Parameters<typeof requireUser>[0]) => {
    const auth = requireUser(c);
    const ctx = readCtx(deps.db, deps.clock);
    const user = await getUser(ctx, auth.user.id);
    return meJson(ctx, { ...c.get("auth"), user: user ?? auth.user });
  };

  app.patch(`${P}/me/profile`, async (c) => {
    const auth = requireScope(c, "write");
    const body = await jsonBody(c);
    const name = field.string(body, "display_name", { max: 200 }).trim();
    if (name === "") {
      throw new AwikiError("invalid_argument", "`display_name` can't be blank.", {
        details: { field: "display_name", reason: "blank" },
      });
    }
    await transaction(deps.db, (ctx) => setDisplayName(ctx, auth.user.id, name), deps.clock);
    return c.json(await me(c));
  });

  app.put(`${P}/me/password`, async (c) => {
    const auth = requireUser(c);
    const body = await jsonBody(c);
    const current = field.string(body, "current_password", { max: 1024 });
    const next = accountPassword(body, "new_password");
    const ctx = readCtx(deps.db, deps.clock);
    const user = await getUser(ctx, auth.user.id);
    if (!user?.password_hash) {
      throw new AwikiError("invalid_argument", "This account signs in without a password.", {
        details: { field: "current_password", reason: "no_password" },
      });
    }
    failures.check(user.handle);
    if (!(await verifyPassword(current, user.password_hash))) {
      failures.hit(user.handle);
      throw new AwikiError("invalid_argument", "The current password is wrong.", {
        hint: "Type the password you sign in with now.",
        details: { field: "current_password", reason: "wrong" },
      });
    }
    failures.reset(user.handle);
    const hash = await hashPassword(next);
    await transaction(
      deps.db,
      async (tx) => {
        await setPasswordHash(tx, user.id, hash);
        await deleteOtherSessions(tx, user.id, auth.session?.id ?? null);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });

  app.put(`${P}/me/avatar`, async (c) => {
    const auth = requireScope(c, "write");
    const length = Number(c.req.header("Content-Length") ?? "0");
    if (length > MAX_AVATAR_BYTES) {
      throw new AwikiError("payload_too_large", "The picture is larger than 1 MiB.", {
        hint: "Use a smaller image; 256×256 is plenty.",
        details: { limit: MAX_AVATAR_BYTES, size: length },
      });
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > MAX_AVATAR_BYTES) {
      throw new AwikiError("payload_too_large", "The picture is larger than 1 MiB.", {
        details: { limit: MAX_AVATAR_BYTES, size: bytes.length },
      });
    }
    if (!sniffImage(bytes)) {
      throw new AwikiError("invalid_argument", "The picture must be a PNG, JPEG or WebP image.", {
        hint: "SVG and other formats are not accepted.",
        details: { field: "body", reason: "image_type" },
      });
    }
    const ref = await deps.blobs.put(bytes);
    await transaction(
      deps.db,
      async (tx) => {
        await recordBlob(tx, ref.sha256, ref.size);
        await setAvatar(tx, auth.user.id, ref.sha256);
      },
      deps.clock,
    );
    return c.json(await me(c));
  });

  app.delete(`${P}/me/avatar`, async (c) => {
    const auth = requireScope(c, "write");
    await setAvatar(readCtx(deps.db, deps.clock), auth.user.id, null);
    return c.body(null, 204);
  });

  app.get(`${P}/users/:user/avatar`, async (c) => {
    const auth = c.get("auth");
    const notFound = new AwikiError("not_found", "No picture.");
    if (!auth.user) throw notFound;
    const user = await findUser(readCtx(deps.db, deps.clock), c.req.param("user").slice(0, 64));
    if (!user?.avatar_sha256 || user.disabled_at !== null) throw notFound;
    const bytes = await deps.blobs.get(user.avatar_sha256);
    const type = bytes && sniffImage(bytes);
    if (!bytes || !type) throw notFound;
    c.header("Content-Type", type);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("Cache-Control", "private, max-age=86400");
    return c.body(bytes as Uint8Array<ArrayBuffer>);
  });

  app.get(`${P}/me/sessions`, async (c) => {
    const auth = requireScope(c, "tokens");
    const { limit, cursor } = pageQuery<{ o: number }>(c);
    const all = await listSessions(readCtx(deps.db, deps.clock), auth.user.id);
    const offset = cursor?.o ?? 0;
    const page = all.slice(offset, offset + limit);
    return c.json({
      items: page.map((s) => ({
        id: s.id,
        user_agent: s.user_agent,
        created_at: s.created_at,
        last_seen_at: s.last_seen_at,
        expires_at: s.expires_at,
        current: s.id === auth.session?.id,
      })),
      next_cursor: all.length > offset + limit ? encodeCursor({ o: offset + limit }) : null,
    });
  });

  app.delete(`${P}/me/sessions`, async (c) => {
    const auth = requireScope(c, "tokens");
    const ended = await deleteOtherSessions(
      readCtx(deps.db, deps.clock),
      auth.user.id,
      auth.session?.id ?? null,
    );
    return c.json({ ended });
  });

  app.delete(`${P}/me/sessions/:session_id`, async (c) => {
    const auth = requireScope(c, "tokens");
    const id = c.req.param("session_id");
    if (!isId("session", id)) throw new AwikiError("not_found", `No session ${id} of yours.`);
    const ctx = readCtx(deps.db, deps.clock);
    const row = await ctx.q
      .selectFrom("sessions")
      .select("user_id")
      .where("id", "=", id)
      .executeTakeFirst();
    // Someone else's session is 404; one of ours that already ended is a no-op.
    if (row && row.user_id !== auth.user.id) {
      throw new AwikiError("not_found", `No session ${id} of yours.`, {
        hint: "List them with `awiki sessions ls`.",
        next: ["awiki sessions ls --json"],
      });
    }
    if (row) await deleteUserSession(ctx, auth.user.id, id);
    if (id === auth.session?.id) clearSessionCookie(c);
    return c.body(null, 204);
  });
}
