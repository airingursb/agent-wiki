import { type Actor, canRead, isAwikiError } from "@awiki/core";
import { beforeAll, describe, expect, it } from "vitest";
import {
  appendEvent,
  appendVersion,
  dropAlias,
  eventsAfter,
  findPageBySlug,
  findReplay,
  getPage,
  getVersionByNumber,
  IDEMPOTENCY_TTL_MS,
  insertPage,
  listGrants,
  listReadablePages,
  listVersions,
  loadPageAccess,
  movePage,
  putGrant,
  putMember,
  recordBlob,
  restorePage,
  revokeGrant,
  slugify,
  softDeletePage,
  storeReplay,
  transaction,
  uniqueSlug,
  updatePageSettings,
} from "../../src/index.js";
import { anonymous, makePage, makeTeam, makeUser, sessionActor } from "./fixtures.js";
import { ENGINES, uniq, useDb } from "./harness.js";

async function failure(
  p: Promise<unknown>,
): Promise<{ code: string; details: Record<string, unknown> }> {
  try {
    await p;
  } catch (err) {
    if (isAwikiError(err))
      return { code: err.code, details: (err.details ?? {}) as Record<string, unknown> };
    throw err;
  }
  throw new Error("expected a failure");
}

describe("slugify", () => {
  it.each([
    ["Q3 Revenue Report", "q3-revenue-report"],
    ["  Café  déjà vu!! ", "cafe-deja-vu"],
    ["报告", "untitled"],
    ["---", "untitled"],
    [`${"a".repeat(63)} b`, "a".repeat(63)],
  ])("%s → %s", (title, slug) => {
    expect(slugify(title)).toBe(slug);
  });
});

for (const engine of ENGINES) {
  describe(`pages on ${engine.name}`, () => {
    const t = useDb(engine);

    it("enforces unique slugs per space and suffixes around taken ones and aliases", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const base = uniq("rep");
      const first = await makePage(t.db(), t.clock, {
        spaceId: space.id,
        ownerId: user.id,
        slug: base,
      });
      expect(
        (
          await failure(
            makePage(t.db(), t.clock, { spaceId: space.id, ownerId: user.id, slug: base }),
          )
        ).details.reason,
      ).toBe("slug_taken");
      expect(await uniqueSlug(t.ctx(), space.id, base)).toBe(`${base}-2`);
      // Moving the page leaves an alias at `base`, which is not free either.
      await transaction(t.db(), (ctx) =>
        movePage(ctx, first.page, { spaceId: space.id, slug: `${base}-2` }),
      );
      expect(await uniqueSlug(t.ctx(), space.id, base)).toBe(`${base}-3`);
      // Another user's space is a separate namespace.
      const other = await makeUser(t.db(), t.clock);
      expect(await uniqueSlug(t.ctx(), other.space.id, base)).toBe(base);
    });

    it("moves pages, follows aliases, and refuses to move onto a live page", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const team = await makeTeam(t.db(), t.clock, user.id);
      const a = await makePage(t.db(), t.clock, { spaceId: space.id, ownerId: user.id });
      const b = await makePage(t.db(), t.clock, { spaceId: space.id, ownerId: user.id });
      const oldSlug = a.page.slug;

      expect(
        (
          await failure(
            transaction(t.db(), (ctx) =>
              movePage(ctx, a.page, { spaceId: space.id, slug: b.page.slug }),
            ),
          )
        ).details.reason,
      ).toBe("slug_taken");

      const moved = await transaction(t.db(), (ctx) =>
        movePage(ctx, a.page, { spaceId: team.id, slug: "renamed" }),
      );
      expect(moved).toMatchObject({ space_id: team.id, slug: "renamed" });
      expect(await findPageBySlug(t.ctx(), space.id, oldSlug)).toMatchObject({
        page: { id: a.page.id },
        viaAlias: true,
      });
      expect(await findPageBySlug(t.ctx(), team.id, "renamed")).toMatchObject({
        page: { id: a.page.id },
        viaAlias: false,
      });
      expect(await findPageBySlug(t.ctx(), space.id, "nothing-here")).toBeNull();

      // b moves onto a's old address: the alias is replaced by the live page.
      const b2 = await transaction(t.db(), (ctx) =>
        movePage(ctx, b.page, { spaceId: space.id, slug: oldSlug }),
      );
      expect(await findPageBySlug(t.ctx(), space.id, oldSlug)).toMatchObject({
        page: { id: b2.id },
        viaAlias: false,
      });
    });

    it("lets an explicit slug take over an alias (D13)", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const a = await makePage(t.db(), t.clock, { spaceId: space.id, ownerId: user.id });
      const old = a.page.slug;
      await transaction(t.db(), (ctx) =>
        movePage(ctx, a.page, { spaceId: space.id, slug: uniq("new") }),
      );
      const c = await transaction(t.db(), async (ctx) => {
        await dropAlias(ctx, space.id, old);
        return insertPage(ctx, {
          spaceId: space.id,
          ownerId: user.id,
          slug: old,
          title: "c",
          kind: "md",
          visibility: "private",
        });
      });
      expect((await findPageBySlug(t.ctx(), space.id, old))?.page.id).toBe(c.id);
    });

    it("keeps password hash and password visibility together (I4)", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const { page } = await makePage(t.db(), t.clock, { spaceId: space.id, ownerId: user.id });
      expect(
        (await failure(updatePageSettings(t.ctx(), page, { visibility: "password" }))).code,
      ).toBe("invalid_argument");
      expect((await failure(updatePageSettings(t.ctx(), page, { password_hash: "h" }))).code).toBe(
        "invalid_argument",
      );
      const p2 = await updatePageSettings(t.ctx(), page, {
        visibility: "password",
        password_hash: "h",
      });
      expect((await getPage(t.ctx(), page.id))?.visibility).toBe("password");
      await updatePageSettings(t.ctx(), p2, { visibility: "internal", password_hash: null });
      expect((await getPage(t.ctx(), page.id))?.password_hash).toBeNull();
    });

    it("soft-deletes and restores", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const { page } = await makePage(t.db(), t.clock, { spaceId: space.id, ownerId: user.id });
      const d = await softDeletePage(t.ctx(), page);
      expect(d.deleted_at).toBe(t.clock.t);
      expect((await loadPageAccess(t.ctx(), sessionActor(user.id), page.id))?.access.deleted).toBe(
        true,
      );
      const r = await restorePage(t.ctx(), d);
      expect((await getPage(t.ctx(), r.id))?.deleted_at).toBeNull();
    });

    it("loads access through the shared loader: owner, member, grant, stranger", async () => {
      const owner = await makeUser(t.db(), t.clock);
      const member = await makeUser(t.db(), t.clock);
      const grantee = await makeUser(t.db(), t.clock);
      const stranger = await makeUser(t.db(), t.clock);
      const team = await makeTeam(t.db(), t.clock, owner.user.id);
      await transaction(t.db(), (ctx) =>
        putMember(ctx, team, { userId: member.user.id, role: "editor", addedBy: owner.user.id }),
      );
      const { page } = await makePage(t.db(), t.clock, {
        spaceId: team.id,
        ownerId: owner.user.id,
      });
      const mine = await makePage(t.db(), t.clock, {
        spaceId: owner.space.id,
        ownerId: owner.user.id,
      });
      await putGrant(t.ctx(), {
        pageId: page.id,
        userId: grantee.user.id,
        scope: "read",
        grantedBy: owner.user.id,
      });

      const access = async (actor: Actor, id = page.id) =>
        (await loadPageAccess(t.ctx(), actor, id))?.access;
      expect(await access(sessionActor(owner.user.id))).toMatchObject({
        spaceRole: "admin",
        grant: null,
      });
      expect(await access(sessionActor(owner.user.id), mine.page.id)).toMatchObject({
        spaceRole: "admin",
      });
      expect(await access(sessionActor(member.user.id))).toMatchObject({
        spaceRole: "editor",
        grant: null,
      });
      expect(await access(sessionActor(grantee.user.id))).toMatchObject({
        spaceRole: null,
        grant: "read",
      });
      expect(await access(sessionActor(stranger.user.id))).toMatchObject({
        spaceRole: null,
        grant: null,
      });
      expect(await access(anonymous)).toMatchObject({ spaceRole: null, grant: null });
      expect(await loadPageAccess(t.ctx(), anonymous, "pg_doesnotexist")).toBeNull();

      await putGrant(t.ctx(), {
        pageId: page.id,
        userId: grantee.user.id,
        scope: "edit",
        grantedBy: owner.user.id,
      });
      expect((await listGrants(t.ctx(), page.id)).map((g) => [g.handle, g.scope])).toEqual([
        [grantee.user.handle, "edit"],
      ]);
      expect(await revokeGrant(t.ctx(), page.id, grantee.user.id)).toBe(true);
      expect(await revokeGrant(t.ctx(), page.id, grantee.user.id)).toBe(false);
      expect(await access(sessionActor(grantee.user.id))).toMatchObject({ grant: null });
    });

    it("filters lists by canRead before the limit (hard rule 6)", async () => {
      const reader = await makeUser(t.db(), t.clock);
      const other = await makeUser(t.db(), t.clock);
      const visible: string[] = [];
      for (let i = 0; i < 12; i++) {
        t.clock.advance(1);
        const vis = i % 4 === 0 ? "internal" : i % 4 === 1 ? "public" : "private";
        const { page } = await makePage(t.db(), t.clock, {
          spaceId: other.space.id,
          ownerId: other.user.id,
          visibility: vis,
        });
        if (vis !== "private") visible.push(page.id);
      }
      const actor = sessionActor(reader.user.id);
      const ids: string[] = [];
      let after: { updatedAt: number; id: string } | undefined;
      for (;;) {
        const rows = await listReadablePages(t.ctx(), actor, {
          spaceId: other.space.id,
          limit: 2,
          after,
        });
        const page = rows.slice(0, 2);
        ids.push(...page.map((r) => r.id));
        for (const r of page) {
          const a = await loadPageAccess(t.ctx(), actor, r.id);
          expect(a && canRead(actor, a.access)).toBe(true);
        }
        if (rows.length <= 2) break;
        const last = page[page.length - 1];
        after = { updatedAt: last.updated_at, id: last.id };
      }
      expect(ids.sort()).toEqual(visible.sort());
      const anon = await listReadablePages(t.ctx(), anonymous, {
        spaceId: other.space.id,
        limit: 50,
      });
      expect(anon.length).toBe(3); // public only
      const q = await listReadablePages(t.ctx(), actor, {
        spaceId: other.space.id,
        limit: 50,
        q: "A PAGE%",
      });
      expect(q.length).toBe(visible.length);
    });
  });

  describe(`versions on ${engine.name}`, () => {
    const t = useDb(engine);
    const SHA = "b".repeat(64);

    async function publish(
      pageId: string,
      authorId: string,
      base: string | null,
      forced = false,
      beforeAppend?: () => Promise<void>,
    ) {
      return transaction(
        t.db(),
        async (ctx) => {
          await beforeAppend?.();
          const page = await getPage(ctx, pageId);
          if (!page) throw new Error("no page");
          return appendVersion(ctx, page, {
            kind: "html",
            title: `t${page.live_number + 1}`,
            bodySha256: SHA,
            bodySize: 5,
            authorId,
            baseVersionId: base,
            forced,
            provenance: { actor_id: authorId, cwd: "/w", git_commit: "abc" },
          });
        },
        t.clock,
      );
    }

    beforeAll(async () => {
      // Recorded once, up front: inserting the same blob in every racing
      // transaction would serialise them by itself and hide a missing lock.
      await transaction(t.db(), (ctx) => recordBlob(ctx, SHA, 5));
      await transaction(t.db(), (ctx) => recordBlob(ctx, SHA, 5)); // idempotent
    });

    it("appends numbered versions and moves the live pointer", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const { page, version: v1 } = await makePage(t.db(), t.clock, {
        spaceId: space.id,
        ownerId: user.id,
      });
      expect(v1.number).toBe(1);
      const v2 = await publish(page.id, user.id, v1.id);
      expect(v2).toMatchObject({ number: 2, base_version_id: v1.id, forced: 0 });
      expect(JSON.parse(v2.provenance)).toEqual({
        actor_id: user.id,
        cwd: "/w",
        git_commit: "abc",
        forced: false,
      });
      expect(await getPage(t.ctx(), page.id)).toMatchObject({
        live_version_id: v2.id,
        live_number: 2,
        title: "t2",
      });
      expect((await getVersionByNumber(t.ctx(), page.id, 1))?.id).toBe(v1.id);
      expect((await listVersions(t.ctx(), page.id, { limit: 1 })).map((v) => v.number)).toEqual([
        2, 1,
      ]);
      expect(
        (await listVersions(t.ctx(), page.id, { limit: 5, before: 2 })).map((v) => v.number),
      ).toEqual([1]);
    });

    it("refuses a stale base with the live version, and records --force (hard rule 4)", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const { page, version: v1 } = await makePage(t.db(), t.clock, {
        spaceId: space.id,
        ownerId: user.id,
      });
      const v2 = await publish(page.id, user.id, v1.id);
      const f = await failure(publish(page.id, user.id, v1.id));
      expect(f.code).toBe("conflict");
      expect(f.details).toEqual({
        reason: "stale_base",
        base: { id: v1.id, number: 1 },
        live: { id: v2.id, number: 2, author: user.id, created_at: v2.created_at },
      });
      expect((await failure(publish(page.id, user.id, null))).details.reason).toBe("stale_base");
      expect((await getPage(t.ctx(), page.id))?.live_number).toBe(2);

      const v3 = await publish(page.id, user.id, v1.id, true);
      expect(v3).toMatchObject({ number: 3, base_version_id: v1.id, forced: 1 });
      expect(JSON.parse(v3.provenance).forced).toBe(true);
    });

    it("lets exactly one of two concurrent publishes from the same base win", async () => {
      const { user, space } = await makeUser(t.db(), t.clock);
      const { page, version: v1 } = await makePage(t.db(), t.clock, {
        spaceId: space.id,
        ownerId: user.id,
      });
      // Postgres: every transaction is open, on its own connection, before
      // any of them reads the page, so they really overlap; without the row
      // lock in appendVersion all four would read live_number 1. SQLite runs
      // transactions one at a time, so a barrier there would deadlock.
      const N = 4;
      let arrived = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const barrier = async () => {
        arrived += 1;
        if (arrived === N) release();
        await gate;
      };
      const results = await Promise.allSettled(
        Array.from({ length: N }, () =>
          publish(page.id, user.id, v1.id, false, engine.name === "pg" ? barrier : undefined),
        ),
      );
      const won = results.filter((r) => r.status === "fulfilled");
      const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(won.length).toBe(1);
      expect(lost.map((r) => isAwikiError(r.reason) && r.reason.code)).toEqual([
        "conflict",
        "conflict",
        "conflict",
      ]);
      const versions = await listVersions(t.ctx(), page.id, { limit: 10 });
      expect(versions.map((v) => v.number)).toEqual([2, 1]);
      // Losers queue behind the winner and see its version, so the CLI can
      // tell the agent exactly what to pull.
      const winner = (won[0] as PromiseFulfilledResult<{ id: string }>).value.id;
      for (const r of lost) {
        expect(r.reason.details).toMatchObject({
          reason: "stale_base",
          live: { id: winner, number: 2 },
        });
      }
    });
  });

  describe(`outbox and idempotency on ${engine.name}`, () => {
    const t = useDb(engine);

    it("commits events with the write and drops them on rollback", async () => {
      const { user } = await makeUser(t.db(), t.clock);
      const before = await eventsAfter(t.ctx(), 0, 1000);
      const start = before.length ? before[before.length - 1].seq : 0;
      await transaction(t.db(), (ctx) =>
        appendEvent(ctx, { type: "page.published", actorId: user.id, payload: { n: 1 } }),
      );
      await expect(
        transaction(t.db(), async (ctx) => {
          await appendEvent(ctx, { type: "page.published", actorId: user.id, payload: { n: 2 } });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      await Promise.all(
        [3, 4, 5].map((n) =>
          transaction(t.db(), (ctx) => appendEvent(ctx, { type: "x", payload: { n } })),
        ),
      );
      const evs = await eventsAfter(t.ctx(), start, 100);
      expect(evs.map((e) => JSON.parse(e.payload).n).sort()).toEqual([1, 3, 4, 5]);
      const seqs = evs.map((e) => e.seq);
      expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
      expect(typeof seqs[0]).toBe("number");
    });

    it("replays, rejects a reused key, and forgets after 7 days (§9.4, D4)", async () => {
      const { user } = await makeUser(t.db(), t.clock);
      const req = {
        actorId: user.id,
        key: uniq("k"),
        method: "POST",
        route: "/api/v1/pages",
        requestSha256: "s1",
      };
      expect(await findReplay(t.ctx(), req)).toBeNull();
      await transaction(
        t.db(),
        (ctx) => storeReplay(ctx, { ...req, response: { status: 201, body: { id: "pg_x" } } }),
        t.clock,
      );
      expect(await findReplay(t.ctx(), req)).toEqual({ status: 201, body: { id: "pg_x" } });
      const reused = await failure(findReplay(t.ctx(), { ...req, requestSha256: "s2" }));
      expect(reused).toEqual({ code: "idempotency_key_reused", details: { key: req.key } });
      expect((await failure(findReplay(t.ctx(), { ...req, route: "/api/v1/other" }))).code).toBe(
        "idempotency_key_reused",
      );

      // A racing duplicate insert fails, so the write it guards rolls back.
      await expect(
        transaction(
          t.db(),
          (ctx) => storeReplay(ctx, { ...req, response: { status: 201, body: {} } }),
          t.clock,
        ),
      ).rejects.toThrow();

      t.clock.advance(IDEMPOTENCY_TTL_MS);
      expect(await findReplay(t.ctx(), { ...req, requestSha256: "s2" })).toBeNull();
      await transaction(
        t.db(),
        (ctx) =>
          storeReplay(ctx, { ...req, requestSha256: "s2", response: { status: 200, body: 1 } }),
        t.clock,
      );
      expect(await findReplay(t.ctx(), { ...req, requestSha256: "s2" })).toEqual({
        status: 200,
        body: 1,
      });
    });
  });
}
