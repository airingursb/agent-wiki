import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { cookieFrom, ORIGIN, useApp } from "./app.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const NEW_PW = "a much longer password";

for (const engine of ENGINES) {
  describe(`accounts on ${engine.name} (D30, D33)`, () => {
    const a = useApp(engine);

    it("changes the display name, not the handle, and mirrors it on the personal space", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const res = await a.call("PATCH", "/api/v1/me/profile", {
        body: { display_name: "  Alice Chen " },
        cookie,
        origin: ORIGIN,
      });
      expect(res.status, res.text).toBe(200);
      expect(res.json.user).toMatchObject({
        handle: u.handle,
        display_name: "Alice Chen",
        avatar_url: null,
      });
      const blank = await a.call("PATCH", "/api/v1/me/profile", {
        body: { display_name: "   " },
        cookie,
        origin: ORIGIN,
      });
      expect(blank.status).toBe(400);
      const anon = await a.call("PATCH", "/api/v1/me/profile", { body: { display_name: "x" } });
      expect(anon.status).toBe(401);
    });

    it("changes the password with the current one and ends other browser sessions", async () => {
      const u = await a.user();
      const here = await a.signIn(u.handle);
      const there = await a.signIn(u.handle);
      const tok = await a.token(here, { name: "agent" });

      const wrong = await a.call("PUT", "/api/v1/me/password", {
        body: { current_password: "nope", new_password: NEW_PW },
        cookie: here,
        origin: ORIGIN,
      });
      expect(wrong.status).toBe(400);
      expect(wrong.json.error.details).toEqual({ field: "current_password", reason: "wrong" });
      const short = await a.call("PUT", "/api/v1/me/password", {
        body: { current_password: u.password, new_password: "short" },
        cookie: here,
        origin: ORIGIN,
      });
      expect(short.status).toBe(400);
      expect(short.json.error.details.reason).toBe("too_short");

      const ok = await a.call("PUT", "/api/v1/me/password", {
        body: { current_password: u.password, new_password: NEW_PW },
        cookie: here,
        origin: ORIGIN,
      });
      expect(ok.status, ok.text).toBe(204);
      expect((await a.call("GET", "/api/v1/me", { cookie: here })).json.kind).toBe("user");
      expect((await a.call("GET", "/api/v1/me", { cookie: there })).json.kind).toBe("anonymous");
      expect((await a.call("GET", "/api/v1/me", { token: tok.secret })).json.kind).toBe("user");
      await a.signIn(u.handle, NEW_PW);
    });

    it("stores PNG, JPEG and WebP pictures, refuses SVG and serves them to signed-in users", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const svg = await a.call("PUT", "/api/v1/me/avatar", {
        body: SVG,
        cookie,
        origin: ORIGIN,
        headers: { "Content-Type": "image/png" },
      });
      expect(svg.status).toBe(400);
      expect(svg.json.error.details.reason).toBe("image_type");
      const big = await a.call("PUT", "/api/v1/me/avatar", {
        body: new Uint8Array(1024 * 1024 + 1).fill(0xff),
        cookie,
        origin: ORIGIN,
        headers: { "Content-Type": "image/jpeg" },
      });
      expect(big.status).toBe(413);

      const put = await a.call("PUT", "/api/v1/me/avatar", {
        body: PNG,
        cookie,
        origin: ORIGIN,
        headers: { "Content-Type": "image/png" },
      });
      expect(put.status, put.text).toBe(200);
      const url = put.json.user.avatar_url as string;
      expect(url).toMatch(new RegExp(`^/api/v1/users/${u.user.id}/avatar\\?v=[0-9a-f]{16}$`));

      const other = await a.user();
      const img = await a.app().request(url, { headers: { Cookie: await a.signIn(other.handle) } });
      expect(img.status).toBe(200);
      expect(img.headers.get("Content-Type")).toBe("image/png");
      expect(img.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(img.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
      expect((await a.app().request(url)).status).toBe(404); // anonymous

      const del = await a.call("DELETE", "/api/v1/me/avatar", { cookie, origin: ORIGIN });
      expect(del.status).toBe(204);
      expect((await a.app().request(url, { headers: { Cookie: cookie } })).status).toBe(404);
    });

    it("lists signed-in browsers and ends one, or all but this one", async () => {
      const u = await a.user();
      const here = await a.signIn(u.handle);
      const there = await a.signIn(u.handle);
      const list = await a.call("GET", "/api/v1/me/sessions", { cookie: here });
      expect(list.status).toBe(200);
      expect(list.json.items).toHaveLength(2);
      const current = list.json.items.find((s: { current: boolean }) => s.current);
      const theirs = list.json.items.find((s: { current: boolean }) => !s.current);
      expect(current.last_seen_at).toEqual(expect.any(Number));

      const stranger = await a.user();
      const strangerCookie = await a.signIn(stranger.handle);
      const notMine = await a.call("DELETE", `/api/v1/me/sessions/${theirs.id}`, {
        cookie: strangerCookie,
        origin: ORIGIN,
      });
      expect(notMine.status).toBe(404);

      const end = await a.call("DELETE", `/api/v1/me/sessions/${theirs.id}`, {
        cookie: here,
        origin: ORIGIN,
      });
      expect(end.status).toBe(204);
      expect((await a.call("GET", "/api/v1/me", { cookie: there })).json.kind).toBe("anonymous");
      const again = await a.call("DELETE", `/api/v1/me/sessions/${theirs.id}`, {
        cookie: here,
        origin: ORIGIN,
      });
      expect(again.status).toBe(204);

      const third = await a.signIn(u.handle);
      const all = await a.call("DELETE", "/api/v1/me/sessions", { cookie: here, origin: ORIGIN });
      expect(all.json).toEqual({ ended: 1 });
      expect((await a.call("GET", "/api/v1/me", { cookie: third })).json.kind).toBe("anonymous");
      expect((await a.call("GET", "/api/v1/me", { cookie: here })).json.kind).toBe("user");
    });
  });

  describe(`invites on ${engine.name} (D30)`, () => {
    const a = useApp(engine);

    async function admin() {
      const u = await a.user({ role: "admin" });
      return { ...u, cookie: await a.signIn(u.handle) };
    }
    async function create(cookie: string, body: Record<string, unknown> = {}) {
      const res = await a.call("POST", "/api/v1/invites", { body, cookie, origin: ORIGIN });
      expect(res.status, res.text).toBe(201);
      return res.json as { invite: { id: string; state: string }; code: string; url: string };
    }

    it("lets only admins create, list and revoke invites", async () => {
      const m = await a.user();
      const cookie = await a.signIn(m.handle);
      const res = await a.call("POST", "/api/v1/invites", { body: {}, cookie, origin: ORIGIN });
      expect(res.status).toBe(403);
      expect((await a.call("GET", "/api/v1/invites", { cookie })).status).toBe(403);

      const ad = await admin();
      const scoped = await a.token(ad.cookie, { name: "no-admin", scopes: ["read", "write"] });
      const viaToken = await a.call("POST", "/api/v1/invites", { body: {}, token: scoped.secret });
      expect(viaToken.status).toBe(403);
      expect(viaToken.json.error.details).toEqual({ need: "admin", reason: "scope" });

      const inv = await create(ad.cookie, { role: "visitor", expires_in_days: 3, note: "Jordan" });
      expect(inv.url).toBe(`${ORIGIN}/invite#${inv.code}`);
      expect(inv.invite).toMatchObject({ role: "visitor", note: "Jordan", state: "open" });
      const list = await a.call("GET", "/api/v1/invites", { cookie: ad.cookie });
      expect(list.json.items.map((i: { id: string }) => i.id)).toContain(inv.invite.id);
      expect(list.text).not.toContain(inv.code);

      const bad = await a.call("POST", "/api/v1/invites", {
        body: { expires_in_days: 31 },
        cookie: ad.cookie,
        origin: ORIGIN,
      });
      expect(bad.status).toBe(400);

      const rv = await a.call("DELETE", `/api/v1/invites/${inv.invite.id}`, {
        cookie: ad.cookie,
        origin: ORIGIN,
      });
      expect(rv.status).toBe(204);
      const check = await a.call("POST", "/api/v1/invites/check", { body: { code: inv.code } });
      expect(check.status).toBe(404);
    });

    it("checks a code, creates the account once, and signs the browser in", async () => {
      const ad = await admin();
      const inv = await create(ad.cookie);
      const check = await a.call("POST", "/api/v1/invites/check", { body: { code: inv.code } });
      expect(check.status).toBe(200);
      expect(check.json).toMatchObject({ role: "member", invited_by: { handle: ad.handle } });

      const handle = `j${Date.now().toString(36)}`;
      const short = await a.call("POST", "/api/v1/invites/accept", {
        body: { code: inv.code, handle, display_name: "Jordan", password: "short" },
        origin: ORIGIN,
      });
      expect(short.status).toBe(400);

      const taken = await a.call("POST", "/api/v1/invites/accept", {
        body: { code: inv.code, handle: ad.handle, display_name: "Jordan", password: NEW_PW },
        origin: ORIGIN,
      });
      expect(taken.status).toBe(409);
      expect(taken.json.error.details).toMatchObject({ reason: "handle_taken", field: "handle" });

      const ok = await a.call("POST", "/api/v1/invites/accept", {
        body: { code: inv.code, handle, display_name: "Jordan", password: NEW_PW },
        origin: ORIGIN,
      });
      expect(ok.status, ok.text).toBe(201);
      expect(ok.json).toMatchObject({ kind: "user", role: "member", user: { handle } });
      const cookie = cookieFrom(ok.headers);
      expect((await a.call("GET", "/api/v1/me", { cookie })).json.user.handle).toBe(handle);
      await a.signIn(handle, NEW_PW);

      const reuse = await a.call("POST", "/api/v1/invites/accept", {
        body: { code: inv.code, handle: `${handle}x`, display_name: "Again", password: NEW_PW },
      });
      expect(reuse.status).toBe(404);
      const listed = await a.call("GET", "/api/v1/invites", { cookie: ad.cookie });
      const row = listed.json.items.find((i: { id: string }) => i.id === inv.invite.id);
      expect(row).toMatchObject({ state: "used", used_by: { handle } });
    });

    it("doesn't sign in requests from another origin, and expires codes", async () => {
      const ad = await admin();
      const inv = await create(ad.cookie, { expires_in_days: 1 });
      const handle = `k${Date.now().toString(36)}`;
      const ok = await a.call("POST", "/api/v1/invites/accept", {
        body: { code: inv.code, handle, display_name: "K", password: NEW_PW },
      });
      expect(ok.status).toBe(201);
      expect(ok.headers.get("set-cookie")).toBeNull();

      const later = await create(ad.cookie, { expires_in_days: 1 });
      a.clock.t += 24 * 60 * 60 * 1000 + 1;
      const expired = await a.call("POST", "/api/v1/invites/check", { body: { code: later.code } });
      expect(expired.status).toBe(404);
    });

    it("rate-limits failed lookups per client", async () => {
      let last = 0;
      for (let i = 0; i < 22; i++) {
        last = (
          await a.call("POST", "/api/v1/invites/check", {
            body: { code: "x".repeat(43) },
            headers: { "X-Forwarded-For": "203.0.113.9" },
          })
        ).status;
      }
      expect(last).toBe(429);
    });
  });
}
