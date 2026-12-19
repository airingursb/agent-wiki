/** `/tokens` (§12.6): list, create and revoke my API tokens. */
import { API_PREFIX, AwikiError, isId, TOKEN_SCOPES } from "@awiki/core";
import type { Hono } from "hono";
import { requireScope } from "../http/auth.js";
import { encodeCursor, field, jsonBody, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { tokenJson } from "../http/serialize.js";
import { json } from "../store/context.js";
import { getSpaceByName } from "../store/spaces.js";
import { checkScopes, createToken, listTokens, revokeToken } from "../store/tokens.js";
import { readCtx } from "../store/tx.js";

const DEFAULT_SCOPES = ["read", "write", "comment", "share"];

export function tokenRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;

  app.get(`${P}/tokens`, async (c) => {
    const auth = requireScope(c, "tokens");
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const ctx = readCtx(deps.db, deps.clock);
    // A user's own tokens: few, and no permission filtering involved.
    let all = await listTokens(ctx, auth.user.id);
    if (cursor)
      all = all.filter(
        (t) => t.created_at < cursor.c || (t.created_at === cursor.c && t.id > cursor.i),
      );
    const page = all.slice(0, limit);
    const last = page[page.length - 1];
    return c.json({
      items: await Promise.all(page.map((t) => tokenJson(ctx, t))),
      next_cursor:
        all.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  app.post(`${P}/tokens`, async (c) => {
    const auth = requireScope(c, "tokens");
    const body = await jsonBody(c);
    const name = field.string(body, "name", { max: 100 });
    const scopes = checkScopes(
      field.stringArray(body, "scopes", { optional: true, max: 10 }) ?? DEFAULT_SCOPES,
    );
    const spaceName = field.string(body, "space", { max: 64, optional: true });
    let expiresAt = field.timestampOrNull(body, "expires_at");
    const ctx = readCtx(deps.db, deps.clock);

    // A token cannot mint a wider token: scopes, space and expiry are bounded by the caller's.
    const caller = auth.token;
    const callerScopes = caller ? json.parse<string[]>(caller.scopes) : [...TOKEN_SCOPES];
    const wider = scopes.filter((s) => !callerScopes.includes(s));
    if (wider.length > 0) {
      throw new AwikiError(
        "forbidden",
        `This token cannot grant scopes it doesn't have: ${wider.join(", ")}.`,
        {
          hint: "Ask for fewer scopes, or create the token from a browser session.",
          details: { need: wider[0], reason: "scope" },
        },
      );
    }
    let spaceId: string | null = null;
    if (spaceName !== undefined) {
      const space = await getSpaceByName(ctx, spaceName);
      if (!space) {
        throw new AwikiError("invalid_argument", `No space named "${spaceName}".`, {
          details: { field: "space", reason: "not_found" },
        });
      }
      spaceId = space.id;
    }
    if (caller?.space_id) {
      if (spaceId !== null && spaceId !== caller.space_id) {
        throw new AwikiError(
          "forbidden",
          "This token is limited to one space and can only create tokens for it.",
          {
            details: { need: "tokens", reason: "space_restricted" },
          },
        );
      }
      spaceId = caller.space_id;
    }
    if (caller?.expires_at != null && (expiresAt === null || expiresAt > caller.expires_at)) {
      expiresAt = caller.expires_at;
    }
    if (expiresAt !== null && expiresAt <= ctx.now()) {
      throw new AwikiError("invalid_argument", "`expires_at` is in the past.", {
        details: { field: "expires_at", reason: "past" },
      });
    }
    const { token, secret } = await createToken(ctx, {
      userId: auth.user.id,
      name,
      scopes,
      spaceId,
      expiresAt,
    });
    return c.json({ token: await tokenJson(ctx, token), secret }, 201);
  });

  app.delete(`${P}/tokens/:token_id`, async (c) => {
    const auth = requireScope(c, "tokens");
    const id = c.req.param("token_id");
    const ok =
      isId("token", id) && (await revokeToken(readCtx(deps.db, deps.clock), auth.user.id, id));
    if (!ok) {
      throw new AwikiError("not_found", `No token ${id} of yours.`, {
        hint: "List your tokens with `awiki token list`.",
        next: ["awiki token list --json"],
      });
    }
    return c.body(null, 204);
  });
}
