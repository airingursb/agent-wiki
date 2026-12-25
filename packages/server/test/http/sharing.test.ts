import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN } from "./app.js";
import { type SharingPerson, useSharing } from "./sharing-helpers.js";

/** Share links: create, list, revoke, redeem (#121, §12.5, D38). */
const DAY = 24 * 60 * 60 * 1000;

for (const engine of ENGINES) {
  describe(`share links on ${engine.name}`, () => {
    const s = useSharing(engine);
    const { a, person, page } = s;

    async function link(owner: SharingPerson, pageId: string, body?: Record<string, unknown>) {
      const res = await owner.as("POST", `/api/v1/pages/${pageId}/share-links`, body);
      expect(res.status, res.text).toBe(201);
      return res.json as { share_link: { id: string }; secret: string; url: string };
    }
    const redeem = (p: SharingPerson, secret: string) =>
      p.as("POST", "/api/v1/share-links/redeem", { secret });
    const linksOf = async (owner: SharingPerson, pageId: string, q = "") => {
      const res = await owner.as("GET", `/api/v1/pages/${pageId}/share-links${q}`);
      expect(res.status, res.text).toBe(200);
      return res.json as {
        items: { id: string; uses: number; state: string; last_used_at: number | null }[];
        next_cursor: string | null;
      };
    };
    const grantOf = async (owner: SharingPerson, pageId: string, handle: string) => {
      const res = await owner.as("GET", `/api/v1/pages/${pageId}/grants`);
      expect(res.status, res.text).toBe(200);
      return (res.json.items as { user: { handle: string }; scope: string }[]).find(
        (g) => g.user.handle === handle,
      )?.scope;
    };

    it("creates links for managers with defaults, limits and a secret shown once", async () => {
      const owner = await person();
      const pg = await page(owner);
      const created = await link(owner, pg);
      expect(created.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(created.url).toBe(`http://localhost:7420/share#${created.secret}`);
      expect(created.share_link).toMatchObject({
        page_id: pg,
        scope: "read",
        max_uses: 1,
        uses: 0,
        note: null,
        created_by: { id: owner.id, handle: owner.handle },
        created_at: a.clock.t,
        expires_at: a.clock.t + 7 * DAY,
        last_used_at: null,
        revoked_at: null,
        state: "active",
      });
      expect(created.share_link.id).toMatch(/^sl_[0-9a-z]{12}$/);
      const row = await a
        .db()
        .kysely.selectFrom("share_links")
        .selectAll()
        .where("id", "=", created.share_link.id)
        .executeTakeFirstOrThrow();
      expect(row.secret_hash).toBe(createHash("sha256").update(created.secret).digest("hex"));

      const custom = await link(owner, pg, {
        scope: "edit",
        max_uses: 3,
        expires_in_days: 2,
        note: " for the design review ",
      });
      expect(custom.share_link).toMatchObject({
        scope: "edit",
        max_uses: 3,
        expires_at: a.clock.t + 2 * DAY,
        note: "for the design review",
      });

      for (const bad of [
        { max_uses: 0 },
        { max_uses: 101 },
        { max_uses: 1.5 },
        { expires_in_days: 31 },
        { scope: "manage" },
        { note: "x".repeat(201) },
        { secret: "mine" },
      ]) {
        const res = await owner.as("POST", `/api/v1/pages/${pg}/share-links`, bad);
        expect(res.status, JSON.stringify(bad)).toBe(400);
        expect(res.json.error.code).toBe("invalid_argument");
      }
    });

    it("lists newest first without secrets, and only to managers (404 vs 403, §12.9)", async () => {
      const owner = await person();
      const reader = await person();
      const stranger = await person();
      const internal = await page(owner, "internal");
      const first = await link(owner, internal);
      a.clock.advance(1000);
      const second = await link(owner, internal, { note: "bob" });

      const list = await owner.as("GET", `/api/v1/pages/${internal}/share-links`);
      expect(list.json.items.map((l: { id: string }) => l.id)).toEqual([
        second.share_link.id,
        first.share_link.id,
      ]);
      expect(list.text).not.toContain(first.secret);
      expect(list.text).not.toContain(second.secret);
      expect(list.text).not.toContain("secret");
      const one = await linksOf(owner, internal, "?limit=1");
      expect(one.items.map((l) => l.id)).toEqual([second.share_link.id]);
      const rest = await linksOf(owner, internal, `?limit=1&cursor=${one.next_cursor}`);
      expect(rest.items.map((l) => l.id)).toEqual([first.share_link.id]);
      expect(rest.next_cursor).toBeNull();

      // A reader isn't a manager: 403. Someone who can't read: 404.
      const forReader = await reader.as("GET", `/api/v1/pages/${internal}/share-links`);
      expect(forReader.status).toBe(403);
      expect(forReader.json.error.details).toEqual({ need: "manage" });
      expect((await reader.as("POST", `/api/v1/pages/${internal}/share-links`)).status).toBe(403);
      const priv = await page(owner, "private");
      expect((await stranger.as("GET", `/api/v1/pages/${priv}/share-links`)).status).toBe(404);
      expect((await stranger.as("POST", `/api/v1/pages/${priv}/share-links`)).status).toBe(404);
      expect((await a.call("POST", `/api/v1/pages/${priv}/share-links`)).status).toBe(401);

      // Tokens need the share scope.
      const noShare = await owner.agent(["read", "write"]);
      const denied = await noShare("POST", `/api/v1/pages/${internal}/share-links`);
      expect(denied.status).toBe(403);
      expect(denied.json.error.details).toEqual({ need: "share", reason: "scope" });
      const withShare = await owner.agent(["read", "share"]);
      expect((await withShare("POST", `/api/v1/pages/${internal}/share-links`)).status).toBe(201);

      // Deleted pages: 410 to their managers.
      await s.deletePage(owner, priv);
      expect((await owner.as("POST", `/api/v1/pages/${priv}/share-links`)).status).toBe(410);
    });

    it("revokes idempotently, only for managers, and keeps grants made through the link", async () => {
      const owner = await person();
      const bob = await person();
      const reader = await person();
      const pg = await page(owner, "internal");
      const l = await link(owner, pg, { scope: "edit", max_uses: 5 });
      expect((await redeem(bob, l.secret)).json.granted).toBe(true);

      const id = l.share_link.id;
      expect((await reader.as("DELETE", `/api/v1/share-links/${id}`)).status).toBe(404);
      expect((await a.call("DELETE", `/api/v1/share-links/${id}`)).status).toBe(401);
      const noShare = await owner.agent(["read", "write"]);
      expect((await noShare("DELETE", `/api/v1/share-links/${id}`)).status).toBe(403);
      expect((await owner.as("DELETE", "/api/v1/share-links/sl_000000000000")).status).toBe(404);
      expect((await owner.as("DELETE", "/api/v1/share-links/nope")).status).toBe(404);

      expect((await owner.as("DELETE", `/api/v1/share-links/${id}`)).status).toBe(204);
      const revokedAt = a.clock.t;
      a.clock.advance(1000);
      expect((await owner.as("DELETE", `/api/v1/share-links/${id}`)).status).toBe(204);
      const [row] = (await linksOf(owner, pg)).items;
      expect(row).toMatchObject({ id, state: "revoked", revoked_at: revokedAt, uses: 1 });
      expect(await grantOf(owner, pg, bob.handle)).toBe("edit");

      // Revoking an expired link changes nothing.
      const old = await link(owner, pg);
      a.clock.advance(8 * DAY);
      expect((await owner.as("DELETE", `/api/v1/share-links/${old.share_link.id}`)).status).toBe(
        204,
      );
      const after = (await linksOf(owner, pg)).items.find((x) => x.id === old.share_link.id);
      expect(after).toMatchObject({ state: "expired", revoked_at: null });
    });

    it("redeems into a grant, counts the use and emits page.updated", async () => {
      const owner = await person();
      const bob = await person();
      const pg = await page(owner);
      expect((await bob.as("GET", `/api/v1/pages/${pg}`)).status).toBe(404);
      const l = await link(owner, pg, { max_uses: 3 });
      const start = await s.head();

      const res = await redeem(bob, l.secret);
      expect(res.status, res.text).toBe(200);
      expect(res.json).toEqual({
        page: { id: pg, address: `awiki://${owner.handle}/secret-plan` },
        scope: "read",
        granted: true,
      });
      expect((await bob.as("GET", `/api/v1/pages/${pg}`)).status).toBe(200);
      expect(await grantOf(owner, pg, bob.handle)).toBe("read");
      const [used] = (await linksOf(owner, pg)).items;
      expect(used).toMatchObject({ uses: 1, last_used_at: a.clock.t, state: "active" });

      const events = await a
        .db()
        .kysely.selectFrom("events")
        .selectAll()
        .where("seq", ">", start)
        .execute();
      expect(events.map((e) => [e.type, e.page_id, e.actor_id, JSON.parse(e.payload)])).toEqual([
        ["page.updated", pg, bob.id, { page: pg, changed: ["grants"] }],
      ]);

      // Already has that access: no use counted, no event.
      const again = await redeem(bob, l.secret);
      expect(again.json).toMatchObject({ scope: "read", granted: false });
      const self = await redeem(owner, l.secret);
      expect(self.json).toMatchObject({ granted: false });
      expect((await linksOf(owner, pg)).items[0]?.uses).toBe(1);
      expect(await s.head()).toBe(start + 1);

      // Signed-out callers get 401; visitors may redeem.
      expect(
        (await a.call("POST", "/api/v1/share-links/redeem", { body: { secret: l.secret } })).status,
      ).toBe(401);
      const visitor = await person("visitor");
      expect((await redeem(visitor, l.secret)).json.granted).toBe(true);
      expect((await visitor.as("GET", `/api/v1/pages/${pg}`)).status).toBe(200);
      expect((await linksOf(owner, pg)).items[0]).toMatchObject({ uses: 2 });

      // The body is validated.
      expect((await bob.as("POST", "/api/v1/share-links/redeem", {})).status).toBe(400);
      expect((await bob.as("POST", "/api/v1/share-links/redeem")).status).toBe(400);
      expect(
        (await bob.as("POST", "/api/v1/share-links/redeem", { secret: l.secret, x: 1 })).status,
      ).toBe(400);
    });

    it("raises read to edit and never lowers edit to read", async () => {
      const owner = await person();
      const bob = await person();
      const pg = await page(owner);
      const readLink = await link(owner, pg, { max_uses: 5 });
      const editLink = await link(owner, pg, { scope: "edit", max_uses: 5 });

      expect((await redeem(bob, readLink.secret)).json.granted).toBe(true);
      const raised = await redeem(bob, editLink.secret);
      expect(raised.json).toMatchObject({ scope: "edit", granted: true });
      expect(await grantOf(owner, pg, bob.handle)).toBe("edit");

      const lower = await redeem(bob, readLink.secret);
      expect(lower.json).toMatchObject({ scope: "read", granted: false });
      expect(await grantOf(owner, pg, bob.handle)).toBe("edit");
      const uses = Object.fromEntries((await linksOf(owner, pg)).items.map((l) => [l.id, l.uses]));
      expect(uses).toEqual({ [readLink.share_link.id]: 1, [editLink.share_link.id]: 1 });

      // Space editors already have edit: an edit link counts nothing for them.
      const editor = await person();
      const name = await s.team(owner, [[editor, "editor"]]);
      const teamPage = await page(owner, "private", name);
      const teamLink = await link(owner, teamPage, { scope: "edit" });
      expect((await redeem(editor, teamLink.secret)).json.granted).toBe(false);
      expect((await linksOf(owner, teamPage)).items[0]?.uses).toBe(0);
    });

    it("makes a grant for someone who only unlocked the page's password", async () => {
      const owner = await person();
      const guest = await person("visitor");
      const pg = await page(owner);
      const set = await owner.as("PATCH", `/api/v1/pages/${pg}`, {
        visibility: "password",
        password: "correct horse",
      });
      expect(set.status, set.text).toBe(200);
      const open = await guest.as("POST", `/api/v1/pages/${pg}/unlock`, {
        password: "correct horse",
      });
      expect(open.status, open.text).toBe(200);
      const unlock = (open.headers.get("Set-Cookie") ?? "").split(";")[0] as string;
      const l = await link(owner, pg);
      const redeemed = await a.call("POST", "/api/v1/share-links/redeem", {
        cookie: `${guest.cookie}; ${unlock}`,
        origin: ORIGIN,
        body: { secret: l.secret },
      });
      expect(redeemed.json).toMatchObject({ granted: true, scope: "read" });
      expect(await grantOf(owner, pg, guest.handle)).toBe("read");
      // The unlock lapses; the grant doesn't.
      expect((await guest.as("GET", `/api/v1/pages/${pg}`)).status).toBe(200);
    });

    it("keeps edit when a read and an edit link are redeemed at once", async () => {
      const owner = await person();
      const bob = await person();
      for (let i = 0; i < 5; i++) {
        const pg = await page(owner);
        const read = await link(owner, pg);
        const edit = await link(owner, pg, { scope: "edit" });
        await Promise.all([redeem(bob, edit.secret), redeem(bob, read.secret)]);
        expect(await grantOf(owner, pg, bob.handle)).toBe("edit");
      }
    });

    it("answers every dead link with the same 404", async () => {
      const owner = await person();
      const bob = await person();
      const carol = await person();
      const pg = await page(owner);

      const revoked = await link(owner, pg);
      await owner.as("DELETE", `/api/v1/share-links/${revoked.share_link.id}`);
      const usedUp = await link(owner, pg);
      expect((await redeem(carol, usedUp.secret)).json.granted).toBe(true);
      const expired = await link(owner, pg, { expires_in_days: 1 });
      const otherSpace = await link(owner, pg);
      const gonePage = await page(owner);
      const deleted = await link(owner, gonePage);
      a.clock.advance(DAY + 1);
      await s.deletePage(owner, gonePage);
      const name = await s.team(bob);
      const spaceToken = await bob.agent(["read"], name);

      const answers = [
        await redeem(bob, randomBytes(32).toString("base64url")),
        await redeem(bob, "not-a-secret"),
        await redeem(bob, revoked.secret),
        await redeem(bob, usedUp.secret),
        await redeem(bob, expired.secret),
        await redeem(bob, deleted.secret),
        await spaceToken("POST", "/api/v1/share-links/redeem", { secret: otherSpace.secret }),
      ];
      for (const r of answers) expect(r.status, r.text).toBe(404);
      const first = s.errorOf(answers[0] as never);
      expect(first).toMatchObject({ code: "not_found" });
      for (const r of answers) expect(s.errorOf(r as never)).toEqual(first);
      // None of them counted a use or made a grant.
      expect(await grantOf(owner, pg, bob.handle)).toBeUndefined();
      // The same link still works for bob without the space restriction.
      expect((await redeem(bob, otherSpace.secret)).json.granted).toBe(true);
    });

    it("lets exactly one of several concurrent redemptions use a single-use link", async () => {
      const owner = await person();
      const pg = await page(owner);
      const l = await link(owner, pg, { max_uses: 1 });
      const people = await Promise.all([person(), person(), person(), person(), person()]);
      const results = await Promise.all(people.map((p) => redeem(p, l.secret)));
      const ok = results.filter((r) => r.status === 200);
      expect(ok.map((r) => r.json.granted)).toEqual([true]);
      expect(results.filter((r) => r.status === 404)).toHaveLength(4);
      expect((await linksOf(owner, pg)).items[0]).toMatchObject({ uses: 1, state: "used_up" });
      const grants = await owner.as("GET", `/api/v1/pages/${pg}/grants`);
      expect(grants.json.items).toHaveLength(1);
    });

    it("rate-limits failed redemptions per client", async () => {
      const bob = await person();
      let last = 0;
      for (let i = 0; i < 22; i++) {
        last = (
          await a.call("POST", "/api/v1/share-links/redeem", {
            cookie: bob.cookie,
            origin: ORIGIN,
            body: { secret: "x".repeat(43) },
            headers: { "X-Forwarded-For": "203.0.113.77" },
          })
        ).status;
      }
      expect(last).toBe(429);
    });
  });
}
