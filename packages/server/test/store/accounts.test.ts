import { isAwikiError } from "@awiki/core";
import { describe, expect, it } from "vitest";
import {
  authenticateToken,
  createTeamSpace,
  createToken,
  createUser,
  findUser,
  getPersonalSpace,
  getUser,
  hashSecret,
  listMembers,
  listSpacesForUser,
  listTokens,
  putMember,
  removeMember,
  revokeToken,
  spaceRole,
  TOKEN_SECRET,
  touchToken,
  transaction,
} from "../../src/index.js";
import { makeTeam, makeUser } from "./fixtures.js";
import { ENGINES, uniq, useDb } from "./harness.js";

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (isAwikiError(err))
      return `${err.code}${(err.details as { reason?: string })?.reason ? `:${(err.details as { reason?: string }).reason}` : ""}`;
    throw err;
  }
  return "ok";
}

for (const engine of ENGINES) {
  describe(`users and spaces on ${engine.name}`, () => {
    const t = useDb(engine);

    it("creates a personal space named after the handle (D2)", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      expect(space).toMatchObject({ name: user.handle, kind: "personal", owner_id: user.id });
      expect(await getPersonalSpace(t.ctx(), user.id)).toEqual(space);
      expect((await findUser(t.ctx(), user.handle))?.id).toBe(user.id);
      expect((await findUser(t.ctx(), user.id))?.handle).toBe(user.handle);
      expect(await spaceRole(t.ctx(), space, user.id)).toBe("admin");
    });

    it("shares one namespace between handles and space names", async () => {
      const a = await makeUser(t.db(), t.clock);
      const team = await makeTeam(t.db(), t.clock, a.user.id);
      expect(
        await code(
          transaction(t.db(), (ctx) => createUser(ctx, { handle: team.name, displayName: "x" })),
        ),
      ).toBe("conflict:slug_taken");
      expect(
        await code(
          transaction(t.db(), (ctx) =>
            createTeamSpace(ctx, { name: a.user.handle, title: "x", ownerId: a.user.id }),
          ),
        ),
      ).toBe("conflict:slug_taken");
      expect(await code(makeUser(t.db(), t.clock, a.user.handle))).toBe("conflict:slug_taken");
    });

    it("rejects invalid handles and duplicate emails, leaving nothing behind", async () => {
      for (const bad of ["", "A", "-a", "a-", "a_b", "x".repeat(65)]) {
        expect(
          await code(
            transaction(t.db(), (ctx) => createUser(ctx, { handle: bad, displayName: "x" })),
          ),
        ).toBe("invalid_argument:pattern");
      }
      const email = `${uniq("m")}@example.com`;
      await transaction(t.db(), (ctx) =>
        createUser(ctx, { handle: uniq(), displayName: "x", email }),
      );
      const h = uniq();
      expect(
        await code(
          transaction(t.db(), (ctx) => createUser(ctx, { handle: h, displayName: "x", email })),
        ),
      ).toBe("conflict:slug_taken");
      expect(await findUser(t.ctx(), h)).toBeUndefined();
    });

    it("manages team members and keeps one admin", async () => {
      const a = await makeUser(t.db(), t.clock);
      const b = await makeUser(t.db(), t.clock);
      const team = await makeTeam(t.db(), t.clock, a.user.id);
      expect(await spaceRole(t.ctx(), team, a.user.id)).toBe("admin");
      expect(await spaceRole(t.ctx(), team, b.user.id)).toBeNull();
      expect(await spaceRole(t.ctx(), team, null)).toBeNull();

      await transaction(t.db(), (ctx) =>
        putMember(ctx, team, { userId: b.user.id, role: "viewer", addedBy: a.user.id }),
      );
      expect(await spaceRole(t.ctx(), team, b.user.id)).toBe("viewer");
      expect((await listMembers(t.ctx(), team.id)).map((m) => [m.handle, m.role]).sort()).toEqual(
        [
          [a.user.handle, "admin"],
          [b.user.handle, "viewer"],
        ].sort(),
      );
      expect((await listSpacesForUser(t.ctx(), b.user.id)).map((s) => s.id).sort()).toEqual(
        [b.space.id, team.id].sort(),
      );

      expect(
        await code(
          transaction(t.db(), (ctx) =>
            putMember(ctx, team, { userId: a.user.id, role: "editor", addedBy: a.user.id }),
          ),
        ),
      ).toBe("conflict:last_admin");
      expect(await code(transaction(t.db(), (ctx) => removeMember(ctx, team, a.user.id)))).toBe(
        "conflict:last_admin",
      );

      await transaction(t.db(), (ctx) =>
        putMember(ctx, team, { userId: b.user.id, role: "admin", addedBy: a.user.id }),
      );
      expect(await transaction(t.db(), (ctx) => removeMember(ctx, team, a.user.id))).toBe(true);
      expect(await transaction(t.db(), (ctx) => removeMember(ctx, team, a.user.id))).toBe(false);
      expect(await spaceRole(t.ctx(), team, a.user.id)).toBeNull();
    });

    it("keeps one admin when two admins step down at the same time", async () => {
      const a = await makeUser(t.db(), t.clock);
      const b = await makeUser(t.db(), t.clock);
      const team = await makeTeam(t.db(), t.clock, a.user.id);
      await transaction(t.db(), (ctx) =>
        putMember(ctx, team, { userId: b.user.id, role: "admin", addedBy: a.user.id }),
      );
      // Postgres: both transactions are open before either counts admins.
      // SQLite runs transactions one at a time, so a barrier would deadlock.
      let arrived = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const barrier = async () => {
        if (engine.name !== "pg") return;
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      };
      const results = await Promise.allSettled([
        transaction(t.db(), async (ctx) => {
          await barrier();
          return removeMember(ctx, team, a.user.id);
        }),
        transaction(t.db(), async (ctx) => {
          await barrier();
          return putMember(ctx, team, { userId: b.user.id, role: "viewer", addedBy: b.user.id });
        }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
      const admins = (await listMembers(t.ctx(), team.id)).filter((m) => m.role === "admin");
      expect(admins.length).toBe(1);
    });

    it("refuses members on personal spaces", async () => {
      const a = await makeUser(t.db(), t.clock);
      const b = await makeUser(t.db(), t.clock);
      expect(
        await code(
          transaction(t.db(), (ctx) =>
            putMember(ctx, a.space, { userId: b.user.id, role: "viewer", addedBy: a.user.id }),
          ),
        ),
      ).toBe("invalid_argument:personal");
      expect(await spaceRole(t.ctx(), a.space, b.user.id)).toBeNull();
    });
  });

  describe(`tokens on ${engine.name}`, () => {
    const t = useDb(engine);

    it("stores only a hash and authenticates the secret", async () => {
      const { user } = await makeUser(t.db(), t.clock);
      const { token, secret } = await createToken(t.ctx(), {
        userId: user.id,
        name: "ci",
        scopes: ["read", "write", "read"],
      });
      expect(secret).toMatch(TOKEN_SECRET);
      expect(token.scopes).toEqual(["read", "write"]);
      expect(token).not.toHaveProperty("secret_hash");
      const row = await t
        .ctx()
        .q.selectFrom("tokens")
        .selectAll()
        .where("id", "=", token.id)
        .executeTakeFirstOrThrow();
      expect(row.secret_hash).toBe(hashSecret(secret));
      expect(JSON.stringify(row)).not.toContain(secret);

      const ok = await authenticateToken(t.ctx(), secret);
      expect("token" in ok && ok.token.id).toBe(token.id);
      expect(await authenticateToken(t.ctx(), `${secret.slice(0, -1)}x`)).toEqual({
        problem: "invalid",
      });
      expect(await authenticateToken(t.ctx(), "awiki_short")).toEqual({ problem: "invalid" });
      expect(await authenticateToken(t.ctx(), "")).toEqual({ problem: "invalid" });
    });

    it("reports expired and revoked tokens, and revokes only the owner's", async () => {
      const { user } = await makeUser(t.db(), t.clock);
      const other = await makeUser(t.db(), t.clock);
      const exp = await createToken(t.ctx(), {
        userId: user.id,
        name: "e",
        scopes: ["read"],
        expiresAt: t.clock.t + 1000,
      });
      expect("token" in (await authenticateToken(t.ctx(), exp.secret))).toBe(true);
      t.clock.advance(1000);
      expect(await authenticateToken(t.ctx(), exp.secret)).toEqual({ problem: "expired" });

      const r = await createToken(t.ctx(), { userId: user.id, name: "r", scopes: ["read"] });
      expect(await revokeToken(t.ctx(), other.user.id, r.token.id)).toBe(false);
      expect("token" in (await authenticateToken(t.ctx(), r.secret))).toBe(true);
      expect(await revokeToken(t.ctx(), user.id, r.token.id)).toBe(true);
      expect(await revokeToken(t.ctx(), user.id, r.token.id)).toBe(true);
      expect(await authenticateToken(t.ctx(), r.secret)).toEqual({ problem: "revoked" });
      expect(await revokeToken(t.ctx(), user.id, "tk_doesnotexist")).toBe(false);

      const listed = await listTokens(t.ctx(), user.id);
      expect(listed.map((x) => x.name).sort()).toEqual(["e", "r"]);
      expect(await listTokens(t.ctx(), other.user.id)).toEqual([]);
    });

    it("rejects unknown or empty scopes", async () => {
      const { user } = await makeUser(t.db(), t.clock);
      expect(
        await code(createToken(t.ctx(), { userId: user.id, name: "x", scopes: ["root"] })),
      ).toBe("invalid_argument:unknown");
      expect(await code(createToken(t.ctx(), { userId: user.id, name: "x", scopes: [] }))).toBe(
        "invalid_argument:unknown",
      );
    });

    it("throttles last_used_at to once a minute", async () => {
      const { user } = await makeUser(t.db(), t.clock);
      const { token } = await createToken(t.ctx(), {
        userId: user.id,
        name: "x",
        scopes: ["read"],
      });
      const used = async () =>
        (
          await t
            .ctx()
            .q.selectFrom("tokens")
            .select("last_used_at")
            .where("id", "=", token.id)
            .executeTakeFirstOrThrow()
        ).last_used_at;
      const t0 = t.clock.t;
      await touchToken(t.ctx(), token.id);
      expect(await used()).toBe(t0);
      t.clock.advance(30_000);
      await touchToken(t.ctx(), token.id);
      expect(await used()).toBe(t0);
      t.clock.advance(31_000);
      await touchToken(t.ctx(), token.id);
      expect(await used()).toBe(t.clock.t);
      expect((await getUser(t.ctx(), user.id))?.id).toBe(user.id);
    });
  });
}
